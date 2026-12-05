import { test } from "node:test";
import assert from "node:assert/strict";
import { pinOf, TargetHeld } from "../../src/e2e/hold.ts";
import { runSuite, type Scenario, type SuiteDeps } from "../../src/e2e/suite.ts";
import { MAIN_CALLER, config, fakeGitHub, fakeLinear } from "./fakes.ts";

const TITLE = "E2E check abc123: add a marker file";

// A scenario shaped like single-ticket: a marked ticket, a run, a PR, each cleaned up.
function scenario(o: { end?: "pass" | "throw" | "hang"; log?: string; seen?: (pin: string | null) => void } = {}): Scenario & { reached: Promise<void> } {
  let reached!: () => void;
  const p = new Promise<void>((r) => { reached = r; });
  return {
    name: "fake",
    reached: p,
    async run(ctx) {
      const issue = await ctx.linear.createIssue({ teamId: ctx.ids.teamId, stateId: ctx.ids.stateId, title: TITLE, description: "body", labelIds: [ctx.ids.markerLabelId] });
      ctx.trackCleanup(() => ctx.linear.deleteIssue(issue.id));
      ctx.ticketText(TITLE);
      ctx.trackCleanup(async () => {
        for (const pr of await ctx.github.openPrs(ctx.config.targetRepo)) await ctx.github.closePr(ctx.config.targetRepo, pr.number);
      });
      gh.prs.push({ number: 7, url: "https://github.example/pr/7", headRef: issue.branchName, headSha: "abc", author: "x" });
      gh.runs.push({ id: 1, url: "https://github.example/run/1", event: "repository_dispatch", status: "completed", conclusion: "success" });
      gh.logs.set(1, o.log ?? "creating the sandbox took 1.0s\nResult: done");
      ctx.recordRun(gh.runs[0]);
      ctx.recordPr("https://github.example/pr/7");
      o.seen?.(pinOf(gh.caller()));
      reached();
      if (o.end === "throw") throw new Error("PR author was github-actions[bot]");
      if (o.end === "hang") await new Promise(() => {});
    },
  };
}

let gh: ReturnType<typeof fakeGitHub>;

function deps(s: Scenario[], extra: Partial<SuiteDeps> = {}) {
  gh = fakeGitHub();
  const lin = fakeLinear();
  const out: string[] = [];
  const interrupts: ((signal: string) => void)[] = [];
  const exits: number[] = [];
  const d: SuiteDeps = {
    linear: lin.linear, github: gh.github, config, scenarios: s,
    now: () => 0, sleep: async () => {}, print: (l) => out.push(l),
    onInterrupt: (h) => { interrupts.push(h); return () => { interrupts.splice(interrupts.indexOf(h), 1); }; },
    exit: (c) => { exits.push(c); },
    ...extra,
  };
  return { d, lin, out, interrupts, exits };
}

test("runSuite: a passing scenario prints PASS with links, and the caller is back on main", async () => {
  let pinned: string | null = null;
  const t = deps([scenario({ seen: (p) => { pinned = p; } })]);
  const r = await runSuite(t.d, { ref: "feature" });
  assert.equal(pinned, "feature");
  assert.equal(r.code, 0);
  assert.deepEqual(t.out.slice(-4), ["PASS fake", "  run: https://github.example/run/1", "  pr:  https://github.example/pr/7", "1 passed, 0 failed"]);
  assert.equal(gh.caller(), MAIN_CALLER);
  assert.equal(gh.locked(), false);
  assert.equal(t.interrupts.length, 0);
});

test("runSuite: a failed scenario still closes its PR, deletes its ticket and restores the caller", async () => {
  const t = deps([scenario({ end: "throw" })]);
  const r = await runSuite(t.d, { ref: "feature" });
  assert.equal(r.code, 1);
  assert.equal(r.results[0].ok, false);
  assert.match(t.out.join("\n"), /FAIL fake: PR author was github-actions\[bot\]/);
  assert.deepEqual(t.lin.calls, ["create issue-1 [marker]", "delete issue-1"]);
  assert.ok(gh.calls.includes("close #7"));
  assert.ok(gh.calls.indexOf("close #7") < gh.calls.lastIndexOf(`write ${config.callerPath}`));
  assert.equal(gh.caller(), MAIN_CALLER);
  assert.equal(gh.locked(), false);
});

test("runSuite: SIGINT mid-scenario cleans up, restores the caller and exits 130", async () => {
  const s = scenario({ end: "hang" });
  const t = deps([s]);
  void runSuite(t.d, { ref: "feature" });
  await s.reached;
  assert.equal(pinOf(gh.caller()), "feature");
  t.interrupts[0]("SIGINT");
  for (let i = 0; i < 20 && t.exits.length === 0; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.exits, [130]);
  assert.equal(gh.caller(), MAIN_CALLER);
  assert.equal(gh.locked(), false);
  assert.deepEqual(t.lin.calls, ["create issue-1 [marker]", "delete issue-1"]);
  assert.ok(gh.calls.includes("close #7"));
});

test("runSuite: SIGTERM exits 143; an interrupt while the caller is being pinned still lets go of the target", async () => {
  const t = deps([scenario({ end: "hang" })]);
  let pinned: (() => void) | undefined;
  const read = gh.github.readFile;
  // Hold the pin step open, interrupt there, then let it finish.
  gh.github.readFile = async (r, p) => { await new Promise<void>((res) => { pinned = res; }); gh.github.readFile = read; return read(r, p); };
  void runSuite(t.d, { ref: "feature" });
  for (let i = 0; i < 20 && !pinned; i++) await new Promise((r) => setImmediate(r));
  assert.equal(t.interrupts.length, 1);
  t.interrupts[0]("SIGTERM");
  pinned!();
  for (let i = 0; i < 50 && t.exits.length === 0; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.exits, [143]);
  assert.equal(gh.caller(), MAIN_CALLER);
  assert.equal(gh.locked(), false);
});

test("runSuite: a run log containing the ticket's title fails the scenario", async () => {
  const t = deps([scenario({ log: `creating the sandbox took 1.0s\n${TITLE}\nResult: done` })]);
  const r = await runSuite(t.d, { ref: "feature" });
  assert.equal(r.code, 1);
  assert.match(r.results[0].error!, /contains the ticket's text/);
});

test("runSuite: a held target is refused before any change to it", async () => {
  const t = deps([scenario()]);
  gh = fakeGitHub({ lock: { note: "another run", createdAt: 0 } });
  await assert.rejects(runSuite({ ...t.d, github: gh.github }, { ref: "feature" }), TargetHeld);
  assert.deepEqual(gh.calls, []);
  assert.deepEqual(t.lin.calls, []);
});

test("runSuite: an unknown scenario, a bad ref or a missing Linear label fails before the target is touched", async () => {
  const t = deps([scenario()]);
  await assert.rejects(runSuite(t.d, { ref: "feature", only: ["nope"] }), /unknown scenario nope; known: fake/);
  await assert.rejects(runSuite(t.d, { ref: "-x" }), /--ref/);
  await assert.rejects(runSuite({ ...t.d, linear: { ...t.lin.linear, resolve: async () => { throw new Error("no label e2e-test in team ENG"); } } }, { ref: "feature" }), /no label/);
  assert.deepEqual(gh.calls, []);
});
