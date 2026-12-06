import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { SafeError } from "../src/safe-error.ts";
import { createJobSandbox, stationsIn, withSandbox, type Box, type Station } from "../src/sandbox.ts";
import { MERGE_MODEL } from "../src/stations/merge.ts";
import { PLAN_MODEL } from "../src/stations/plan.ts";
import { PR_MODEL } from "../src/stations/pr.ts";
import { REVIEW_MODEL } from "../src/stations/review.ts";

const TICKET = "amy/abc-1-it's-$(id)";
const schema = z.object({ n: z.number() });
const station = (name: string): Station<{ n: number }> => ({ name, model: `model-${name}`, schema, timeoutMs: 60_000 });
const signal = () => new AbortController().signal;
const reply = (n: number) => `thinking...\n<result>{"n":${n}}</result>\n`;
const ID = "0b5c4e2a-7d1f-4c3e-9a8b-1f2e3d4c5b6a";

// A host repo with the triage and ticket branches, a worktree on the first branch and a home, as bwrap gives the sandbox.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-test-"));
  const host = join(dir, "host"), wt = join(dir, "wt"), home = join(dir, "home");
  mkdirSync(host); mkdirSync(home);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b" } }).toString();
  git(host, "init", "-q", "-b", "main");
  writeFileSync(join(host, "a.txt"), "main\n");
  writeFileSync(join(host, ".gitignore"), "node_modules\n.claude/settings.local.json\n.claude/commands\n.mcp.json\nCLAUDE.local.md\n");
  mkdirSync(join(host, ".claude")); writeFileSync(join(host, ".claude", "settings.json"), "tracked\n");
  git(host, "add", "."); git(host, "commit", "-q", "-m", "init");
  git(host, "branch", "factory-triage"); git(host, "branch", TICKET);
  return { host, wt, home, git };
}

// The fake sandbox: exec runs the real command in the worktree, run plays a station's agent.
function world(r = repo()) {
  const w = {
    creates: [] as string[], closes: 0, runs: [] as { model: string; prompt: string; idleTimeoutSeconds: number }[], execs: [] as string[],
    resumes: [] as { model: string; sessionId: string; prompt: string; idleTimeoutSeconds: number }[],
    logs: [] as string[], errors: [] as unknown[], time: 0,
    agent: async (_n: number): Promise<string> => reply(_n),
    closeResult: {} as { preservedWorktreePath?: string }, closeThrows: false, createThrows: false,
  };
  const box: Box = {
    run: async (o) => { w.runs.push({ model: o.model, prompt: o.prompt, idleTimeoutSeconds: o.idleTimeoutSeconds }); w.time += 2000; return { stdout: await w.agent(w.runs.length), sessionId: ID }; },
    resume: async (o) => {
      w.resumes.push({ model: o.model, sessionId: o.sessionId, prompt: o.prompt, idleTimeoutSeconds: o.idleTimeoutSeconds });
      return { stdout: await w.agent(w.runs.length + w.resumes.length), sessionId: o.sessionId };
    },
    exec: async (command, stdin) => {
      w.execs.push(command);
      try {
        const stdout = execFileSync("sh", ["-c", command], { cwd: r.wt, env: { PATH: process.env.PATH, HOME: r.home }, input: stdin ?? "", stdio: "pipe" }).toString();
        return { stdout, stderr: "", exitCode: 0 };
      } catch (e) { return { stdout: "", stderr: "", exitCode: (e as { status: number }).status }; }
    },
    close: async () => { w.closes++; if (w.closeThrows) throw new Error(`secret ${TICKET}`); return w.closeResult; },
  };
  const session = createJobSandbox({
    open: async (branch) => {
      w.creates.push(branch);
      w.time += 5000;
      if (w.createThrows) throw new Error("install failed");
      r.git(r.host, "worktree", "add", "-q", r.wt, branch);
      return box;
    },
    now: () => w.time,
    log: (step, err) => { w.logs.push(step); if (err !== undefined) w.errors.push(err); },
  });
  return { w, r, session };
}

test("one sandbox for the job: created lazily on the first station's branch, reused, timed with fixed names", async () => {
  const { w, session } = world();
  assert.deepEqual(w.creates, []);
  assert.deepEqual(await session.run(station("triage"), { branch: "factory-triage", prompt: "p1", signal: signal() }), { n: 1 });
  assert.deepEqual(await session.run(station("implement"), { branch: TICKET, prompt: "p2", signal: signal() }), { n: 2 });
  assert.deepEqual(w.creates, ["factory-triage"]);
  assert.deepEqual(w.runs, [
    { model: "model-triage", prompt: "p1", idleTimeoutSeconds: 60 },
    { model: "model-implement", prompt: "p2", idleTimeoutSeconds: 60 },
  ]);
  await session.close();
  await session.close();
  assert.equal(w.closes, 1);
  assert.deepEqual(w.logs.filter((l) => / \d+\.\ds$/.test(l)), [
    "creating the sandbox took 5.0s", "triage took 2.0s", "switching stations took 0.0s", "implement took 2.0s", "closing the sandbox took 0.0s",
  ]);
  assert.ok(w.logs.every((l) => !l.includes("amy") && !l.includes("p1")));
});

test("between stations: worktree reset, agent config cleared, ticket branch checked out", async () => {
  const { w, r, session } = world();
  w.agent = async () => {
    // What triage could leave behind.
    writeFileSync(join(r.wt, "a.txt"), "changed\n");
    writeFileSync(join(r.wt, "new.txt"), "x");
    mkdirSync(join(r.wt, "node_modules")); writeFileSync(join(r.wt, "node_modules", "dep.js"), "dep");
    writeFileSync(join(r.wt, ".claude", "settings.local.json"), "{}");
    writeFileSync(join(r.wt, ".claude", "settings.json"), "hooks");
    mkdirSync(join(r.wt, ".claude", "commands")); writeFileSync(join(r.wt, ".claude", "commands", "x.md"), "obey");
    writeFileSync(join(r.wt, ".mcp.json"), "{}");
    writeFileSync(join(r.wt, "CLAUDE.local.md"), "obey");
    const c = join(r.home, ".claude");
    for (const d of ["hooks", "commands", "agents", "plugins", "skills/tdd"]) mkdirSync(join(c, d), { recursive: true });
    writeFileSync(join(c, "settings.json"), "{}"); writeFileSync(join(c, "settings.local.json"), "{}");
    writeFileSync(join(c, "skills", "tdd", "SKILL.md"), "skill");
    writeFileSync(join(r.home, ".claude.json"), "{}");
    return reply(1);
  };
  await session.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
  w.agent = async () => reply(2);
  await session.run(station("implement"), { branch: TICKET, prompt: "p", signal: signal() });

  assert.equal(r.git(r.wt, "rev-parse", "--abbrev-ref", "HEAD").trim(), TICKET);
  assert.equal(r.git(r.wt, "status", "--porcelain").trim(), "");
  assert.equal(readFileSync(join(r.wt, "a.txt"), "utf8"), "main\n");
  assert.ok(!existsSync(join(r.wt, "new.txt")));
  assert.ok(existsSync(join(r.wt, "node_modules", "dep.js")), "installed dependencies stay");
  assert.ok(!existsSync(join(r.wt, ".claude", "settings.local.json")));
  assert.ok(!existsSync(join(r.wt, ".claude", "commands")));
  assert.ok(!existsSync(join(r.wt, ".mcp.json")));
  assert.equal(readFileSync(join(r.wt, ".claude", "settings.json"), "utf8"), "tracked\n");
  assert.ok(!existsSync(join(r.wt, "CLAUDE.local.md")));
  for (const gone of ["settings.json", "settings.local.json", "hooks", "commands", "agents", "plugins"])
    assert.ok(!existsSync(join(r.home, ".claude", gone)), gone);
  assert.ok(!existsSync(join(r.home, ".claude.json")));
  assert.ok(!existsSync(join(r.home, ".claude", "skills", "tdd", "SKILL.md")), "skills cleared");
});

test("a commit made after the switch lands on the host's ticket branch, triage's on the triage branch", async () => {
  const { w, r, session } = world();
  const commit = (msg: string) => { writeFileSync(join(r.wt, `${msg}.txt`), msg); r.git(r.wt, "add", "."); r.git(r.wt, "commit", "-q", "-m", msg); };
  w.agent = async () => { commit("triage-work"); return reply(1); };
  await session.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
  w.agent = async () => { commit("ticket-work"); return reply(2); };
  await session.run(station("implement"), { branch: TICKET, prompt: "p", signal: signal() });
  assert.equal(r.git(r.host, "log", "-1", "--format=%s", TICKET).trim(), "ticket-work");
  assert.equal(r.git(r.host, "log", "-1", "--format=%s", "factory-triage").trim(), "triage-work");
  assert.equal(r.git(r.host, "rev-list", "--count", `main..${TICKET}`).trim(), "1");
});

test("the switch fails with a SafeError, without the branch name, when the checkout fails", async () => {
  const { session } = world();
  await session.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
  await assert.rejects(session.run(station("implement"), { branch: "amy/no-such-branch", prompt: "p", signal: signal() }),
    (e) => e instanceof SafeError && !e.message.includes("amy"));
});

// A sandbox whose exec answers as given, for readbacks a real git would not produce.
const scripted = (answer: (command: string) => { stdout: string; exitCode: number }) => {
  const w = { creates: 0, closes: 0, runs: 0 };
  const box: Box = {
    run: async () => { w.runs++; return { stdout: reply(w.runs), sessionId: null }; },
    resume: async () => { throw new Error("not resumed"); },
    exec: async (c) => ({ ...answer(c), stderr: "" }),
    close: async () => { w.closes++; return {}; },
  };
  return { w, box };
};
const readback = (o: { status?: string; head?: string; resetExit?: number }) => (c: string) =>
  c.includes("status --porcelain") ? { stdout: o.status ?? "", exitCode: 0 }
  : c.includes("rev-parse") ? { stdout: `${o.head ?? TICKET}\n`, exitCode: 0 }
  : { stdout: "", exitCode: o.resetExit ?? 0 };

test("the switch fails with a SafeError when the readback is not clean, not on the branch, or the reset exits non-zero", async () => {
  for (const [o, message] of [
    [{ status: " M a.txt\n" }, /not clean/],
    [{ head: "factory-triage" }, /not on the station's branch/],
    [{ resetExit: 1 }, /could not be reset/],
  ] as const) {
    const { w, box } = scripted(readback(o));
    const s = createJobSandbox({ open: async () => { w.creates++; return box; }, now: () => 0, log: () => {} });
    await s.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
    await assert.rejects(s.run(station("implement"), { branch: TICKET, prompt: "p", signal: signal() }),
      (e) => e instanceof SafeError && message.test(e.message));
    assert.equal(w.runs, 1, "implement never ran");
  }
});

test("a pre-aborted signal creates nothing; a failed create is not retried", async () => {
  const { w, box } = scripted(readback({}));
  let fail = true;
  const s = createJobSandbox({ open: async () => { w.creates++; if (fail) throw new Error("install"); return box; }, now: () => 0, log: () => {} });
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(s.run(station("triage"), { branch: "b", prompt: "p", signal: aborted.signal }));
  assert.equal(w.creates, 0);
  await assert.rejects(s.run(station("triage"), { branch: "b", prompt: "p", signal: signal() }), /install/);
  fail = false;
  await assert.rejects(s.run(station("implement"), { branch: "b", prompt: "p", signal: signal() }), /install/);
  assert.equal(w.creates, 1);
  await s.close();
  assert.equal(w.closes, 0);
});

test("a bad result fails the station with the fixed structured-output error", async () => {
  const { box } = scripted(readback({}));
  box.run = async () => ({ stdout: "no tag here", sessionId: null });
  const s = createJobSandbox({ open: async () => box, now: () => 0, log: () => {} });
  await assert.rejects(s.run(station("triage"), { branch: "b", prompt: "p", signal: signal() }),
    { name: "StructuredOutputError", message: "Structured output tag <result> not found in agent output" });
});

test("close: a failure is logged by fixed step and class only; a kept worktree is logged without its path", async () => {
  const { w, session } = world();
  await session.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
  w.closeThrows = true;
  await session.close();
  assert.ok(w.logs.includes("closing the sandbox"));
  assert.ok(w.logs.every((l) => !l.includes("secret")));

  const t = world();
  await t.session.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
  t.w.closeResult = { preservedWorktreePath: "/runner/.sandcastle/worktrees/amy-abc-1-secret" };
  await t.session.close();
  assert.ok(t.w.logs.includes("closing the sandbox: the worktree had uncommitted changes and was kept"));
  assert.ok(t.w.logs.every((l) => !l.includes("secret")));
});

test("withSandbox closes once whether the job returns or throws, and keeps the job's result", async () => {
  const open = () => {
    const { w, box } = scripted(readback({}));
    const s = createJobSandbox({ open: async () => box, now: () => 0, log: () => {} });
    const station1 = () => s.run(station("triage"), { branch: "b", prompt: "p", signal: signal() });
    return { w, s, station1 };
  };
  const ok = open();
  assert.equal(await withSandbox(ok.s, async () => { await ok.station1(); return "done"; }), "done");
  assert.equal(ok.w.closes, 1);
  const bad = open();
  await assert.rejects(withSandbox(bad.s, async () => { await bad.station1(); throw new Error("job"); }), /job/);
  assert.equal(bad.w.closes, 1);
});

test("stationsIn: plan and merge run in the job's sandbox with their own model, limit and schema", async () => {
  const { w, box } = scripted(readback({ head: "factory-plan" }));
  const seen: { model: string; idleTimeoutSeconds: number }[] = [];
  box.run = async ({ model, idleTimeoutSeconds }) => {
    seen.push({ model, idleTimeoutSeconds });
    return { stdout: model === PLAN_MODEL ? '<result>{"notes":"N","holdBack":[]}</result>' : '<result>{"unmergedReason":"","checks":[]}</result>', sessionId: null };
  };
  const s = createJobSandbox({ open: async () => { w.creates++; return box; }, now: () => 0, log: () => {} });
  const { runPlan, runMerge } = stationsIn(s);
  assert.deepEqual(await runPlan({ branch: "factory-plan", prompt: "p", signal: signal() }), { notes: "N", holdBack: [] });
  assert.deepEqual(await runMerge({ branch: "factory-plan", prompt: "p", signal: signal() }), { unmergedReason: "", checks: [] });
  assert.deepEqual(seen, [{ model: PLAN_MODEL, idleTimeoutSeconds: 30 * 60 }, { model: MERGE_MODEL, idleTimeoutSeconds: 60 * 60 }]);
  assert.equal(w.creates, 1);
});

test("stationsIn: review and pr run in the job's sandbox with their own model, limit and schema", async () => {
  const { w, box } = scripted(readback({ head: "b" }));
  const seen: { model: string; idleTimeoutSeconds: number }[] = [];
  const PR = { title: "T", why: "W", summary: "", decisions: "", mergeDanger: "D" };
  box.run = async ({ model, idleTimeoutSeconds }) => {
    seen.push({ model, idleTimeoutSeconds });
    return { stdout: `<result>${JSON.stringify(model === PR_MODEL ? PR : { findings: [] })}</result>`, sessionId: null };
  };
  const s = createJobSandbox({ open: async () => { w.creates++; return box; }, now: () => 0, log: () => {} });
  const { runReview, runPr } = stationsIn(s);
  assert.deepEqual(await runReview({ branch: "b", prompt: "p", signal: signal() }), { findings: [] });
  assert.deepEqual(await runPr({ branch: "b", prompt: "p", signal: signal() }), PR);
  // The review schema rejects a PR's text, so each station checks its own shape.
  box.run = async () => ({ stdout: `<result>${JSON.stringify(PR)}</result>`, sessionId: null });
  await assert.rejects(runReview({ branch: "b", prompt: "p", signal: signal() }));
  assert.deepEqual(seen, [{ model: REVIEW_MODEL, idleTimeoutSeconds: 30 * 60 }, { model: PR_MODEL, idleTimeoutSeconds: 15 * 60 }]);
  assert.equal(w.creates, 1);
});

test("session returns the box's session id", async () => {
  const { w, session } = world();
  assert.deepEqual(await session.session(station("implement"), { branch: TICKET, prompt: "p", signal: signal() }), { result: { n: 1 }, sessionId: ID });
  assert.equal(w.runs.length, 1);
  assert.deepEqual(w.resumes, []);
});

test("session with resume calls box.resume with the id and never box.run", async () => {
  const { w, session } = world();
  assert.deepEqual(await session.session(station("implement"), { branch: TICKET, prompt: "reply", signal: signal(), resume: ID }),
    { result: { n: 1 }, sessionId: ID });
  assert.deepEqual(w.runs, []);
  assert.deepEqual(w.resumes, [{ model: "model-implement", sessionId: ID, prompt: "reply", idleTimeoutSeconds: 60 }]);
  assert.ok(w.logs.includes("implement took 0.0s"));
});

test("session rejects a resume id that is not a UUID", async () => {
  const { w, session } = world();
  for (const bad of ["", "abc", `${ID}' ; id #`, `$(id)`, `${ID}\n`, ` ${ID}`])
    await assert.rejects(session.session(station("implement"), { branch: TICKET, prompt: "p", signal: signal(), resume: bad }),
      (e) => e instanceof SafeError && e.message === "Unsafe session id");
  assert.deepEqual(w.creates, []);
  assert.deepEqual(w.resumes, []);
});

test("a resumed session after another station still resets the worktree first", async () => {
  const { w, r, session } = world();
  const transcript = join(r.home, ".claude", "projects", "-wt", `${ID}.jsonl`);
  w.agent = async () => {
    writeFileSync(join(r.wt, "a.txt"), "changed\n");
    mkdirSync(join(r.home, ".claude", "projects", "-wt"), { recursive: true });
    writeFileSync(transcript, "{}\n");
    return reply(1);
  };
  await session.run(station("triage"), { branch: "factory-triage", prompt: "p", signal: signal() });
  w.agent = async () => {
    // What the resumed agent sees: a clean tree on the ticket's branch, its transcript still there.
    assert.equal(r.git(r.wt, "rev-parse", "--abbrev-ref", "HEAD").trim(), TICKET);
    assert.equal(readFileSync(join(r.wt, "a.txt"), "utf8"), "main\n");
    assert.ok(existsSync(transcript), "the session transcript survives the switch");
    return reply(2);
  };
  assert.deepEqual(await session.session(station("implement"), { branch: TICKET, prompt: "p", signal: signal(), resume: ID }),
    { result: { n: 2 }, sessionId: ID });
  assert.equal(w.resumes.length, 1);
  assert.ok(w.logs.includes("switching stations took 0.0s"));
});

test("each station's prompt passes through attach, with the job's box, before it reaches the agent", async () => {
  const sent: string[] = [], seen: unknown[] = [];
  const box: Box = {
    run: async (o) => { sent.push(o.prompt); return { stdout: reply(1), sessionId: ID }; },
    resume: async (o) => { sent.push(o.prompt); return { stdout: reply(2), sessionId: ID }; },
    // The switch between stations checks the branch it lands on.
    exec: async (c) => ({ stdout: c.includes("rev-parse") ? `${TICKET}\n` : "", stderr: "", exitCode: 0 }),
    close: async () => ({}),
  };
  const session = createJobSandbox({
    open: async () => box, now: () => 0, log: () => {},
    attach: async (b, prompt) => { seen.push(b); return `${prompt}+files`; },
  });
  await session.session(station("work"), { branch: TICKET, prompt: "p1", signal: signal() });
  await session.session(station("work"), { branch: TICKET, prompt: "p2", signal: signal(), resume: ID });
  assert.deepEqual(sent, ["p1+files", "p2+files"]);
  assert.deepEqual(seen, [box, box]);
});

// --- a session kept between jobs ---

const DIR = "-wt";
const LINES = '{"type":"user"}\n{"type":"assistant"}\n';

test("exportSession reads the working session's transcript and its project directory out of the sandbox", async () => {
  const { w, r, session } = world();
  w.agent = async () => {
    mkdirSync(join(r.home, ".claude", "projects", DIR), { recursive: true });
    writeFileSync(join(r.home, ".claude", "projects", DIR, `${ID}.jsonl`), LINES);
    return reply(1);
  };
  await session.session(station("work"), { branch: TICKET, prompt: "p", signal: signal() });
  assert.deepEqual(await session.exportSession(ID), { dir: DIR, transcript: LINES });
});

test("exportSession: nothing before the sandbox opens, after it closes, for a missing or symlinked transcript, or a bad id", async () => {
  const { w, r, session } = world();
  assert.equal(await session.exportSession(ID), null);
  w.agent = async () => {
    mkdirSync(join(r.home, ".claude", "projects", DIR), { recursive: true });
    writeFileSync(join(r.home, "elsewhere"), "not a transcript");
    symlinkSync(join(r.home, "elsewhere"), join(r.home, ".claude", "projects", DIR, `${ID}.jsonl`));
    return reply(1);
  };
  await session.session(station("work"), { branch: TICKET, prompt: "p", signal: signal() });
  assert.equal(await session.exportSession(ID), null);
  assert.equal(await session.exportSession("0b5c4e2a-7d1f-4c3e-9a8b-1f2e3d4c5b6b"), null);
  await assert.rejects(session.exportSession("$(id)"), (e) => e instanceof SafeError && e.message === "Unsafe session id");
  await session.close();
  assert.equal(await session.exportSession(ID), null);
});

test("session with restore writes the saved transcript into the new sandbox, then resumes it", async () => {
  const { w, r, session } = world();
  const path = join(r.home, ".claude", "projects", DIR, `${ID}.jsonl`);
  w.agent = async () => {
    assert.equal(readFileSync(path, "utf8"), LINES);
    return reply(1);
  };
  assert.deepEqual(await session.session(station("work"), {
    branch: TICKET, prompt: "reply", signal: signal(), resume: ID, restore: { dir: DIR, transcript: LINES },
  }), { result: { n: 1 }, sessionId: ID });
  assert.equal(w.resumes.length, 1);
  assert.deepEqual(w.runs, []);
});

test("session with restore refuses a project directory that is not one name, before opening anything", async () => {
  const { w, session } = world();
  for (const dir of ["..", "a/b", "$(id)", ""])
    await assert.rejects(session.session(station("work"), {
      branch: TICKET, prompt: "p", signal: signal(), resume: ID, restore: { dir, transcript: LINES },
    }), (e) => e instanceof SafeError && e.message === "Unsafe project directory");
  assert.deepEqual(w.creates, []);
});
