import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTicket } from "../../../src/lines/ship-spec/build.ts";
import { notesComment, outcomeComment, withRecord } from "../../../src/lines/ship-spec/text.ts";
import type { ReviewEnd } from "../../../src/stations/review.ts";
import { createJobSandbox, stationsIn, withSandbox, type Box } from "../../../src/sandbox.ts";
import { TRIAGE_MODEL } from "../../../src/stations/triage.ts";
import { createProgress } from "../../../src/progress.ts";
import {
  BUILT_FOR_WAVE, FAILED, SET_ASIDE_FOR_WAVE, TRIAGED_IMPLEMENTING, WONTFIX_TEXT, WORKFLOW_NOTE, recordMarkdown, stillWorking,
} from "../../../src/voice.ts";
import { BASE_SHA, HEAD_SHA, HOSTILE, IN_PROGRESS, ME, SPEC_BRANCH, SPEC_ID, TODO, payload, specRef, specWorld, uuid } from "./fakes.ts";

const p = { ...payload, spec: { priorStateId: "todo", setAside: [] } };
const entry = { issueId: uuid(2), identifier: "SPEC-2", notesCommentId: "n1" };
const T2 = "amy/spec-2";
const MIN = 60_000;

// A spec run going: the spec In Progress and its branch on origin, with notes for the wave.
function building() {
  const t = specWorld();
  t.w.tickets[SPEC_ID].state = IN_PROGRESS;
  t.w.remote.add(SPEC_BRANCH);
  t.w.noteComments.n1 = { body: notesComment("Call it blockedOn."), authorId: ME };
  return t;
}
const outcome = (kind: string, priorStateId = "todo") => ({ issueId: uuid(2), kind, priorStateId });
const APPROVED: ReviewEnd = { status: "approved", rounds: 1, open: [], notes: [] };

test("ready ticket: branch from the spec branch, built comment, stays In Progress, outcome built", async () => {
  const t = building();
  assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("built"));
  assert.deepEqual(t.w.calls, [
    "save:SPEC-2:false", "state:SPEC-2:prog", `prepare:${T2}:${SPEC_BRANCH}`, `implement:${T2}`, `review:${T2}`, `push:${T2}`,
    "comment:SPEC-2", "response", "save:SPEC-2:true",
  ]);
  assert.deepEqual(t.w.outcomes, [outcome("built")]);
  assert.deepEqual(t.w.saved[0], {
    issueId: uuid(2), sessionId: payload.sessionId, todoStateId: "todo", inProgressStateId: "prog", reported: false, quiet: true,
  });
  assert.equal(t.w.tickets[uuid(2)].comments.at(-1)!.body, outcomeComment("built", withRecord("Built it.", recordMarkdown(APPROVED, []))));
  assert.equal(t.w.tickets[uuid(2)].state.id, "prog");
  const prompt = t.w.agentInputs[0].prompt;
  assert.ok(prompt.includes("WAVE NOTES\nCall it blockedOn.\n"));
  assert.ok(prompt.includes("Identifier: SPEC-1\nTitle: The spec\n\nDescription:\nBuild it all."));
  // Its one session post is the milestone that ends its turn; the checklist is never its to write.
  assert.deepEqual(t.w.activities.map((a) => [a.type, a.body]), [["response", BUILT_FOR_WAVE]]);
  assert.deepEqual(t.w.plans, []);
  assert.equal(t.w.timers.size, 0);
});

test("built comment carries the review and the checks", async () => {
  const t = building();
  const checks = [{ command: "npm test", result: "3 passed, 0 failed" }];
  const note = { blocking: false, axis: "standards" as const, where: "a.ts:1", text: "Name it plainly." };
  t.w.implement = async () => ({ status: "done", summary: "Built it.", checks });
  t.w.review = async () => ({ findings: [note] });
  assert.equal((await buildTicket(p, entry, t.deps)).kind, "built");
  const body = t.w.tickets[uuid(2)].comments.at(-1)!.body;
  assert.equal(body, outcomeComment("built", withRecord("Built it.", recordMarkdown({ ...APPROVED, notes: [note] }, checks))));
  assert.ok(body.endsWith(recordMarkdown({ ...APPROVED, notes: [note] }, checks)));
  // The review looks at what the ticket added over the spec branch.
  const review = t.w.agentInputs.find((a) => a.kind === "review")!;
  assert.equal(review.branch, T2);
  assert.ok(review.prompt.includes(BASE_SHA) && review.prompt.includes(HEAD_SHA));
  for (const l of t.w.logs) assert.ok(!l.includes("Name it plainly"), l);
});

test("review still blocking at the cap: ticket is still built", async () => {
  const t = building();
  const finding = { blocking: true, axis: "brief" as const, where: "a.ts:1", text: "Missing the empty case." };
  let round = 0;
  // Each fix round moves the branch, so every review sees new work.
  t.w.implement = async () => { t.w.head = String(++round).repeat(40); return { status: "done", summary: "Built it.", checks: [] }; };
  t.w.review = async () => ({ findings: [finding] });
  assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("built"));
  assert.deepEqual(t.w.agentInputs.map((a) => a.kind), ["implement", "review", "implement", "review", "implement", "review"]);
  const open: ReviewEnd = { status: "open", rounds: 3, open: [finding], notes: [] };
  assert.equal(t.w.tickets[uuid(2)].comments.at(-1)!.body, outcomeComment("built", withRecord("Built it.", recordMarkdown(open, []))));
  assert.equal(t.w.tickets[uuid(2)].state.id, "prog");
});

test("notes not readable, or not the app's: built without notes", async () => {
  for (const setup of [(t: ReturnType<typeof building>) => t.w.fail.add("getComment"),
    (t: ReturnType<typeof building>) => { t.w.noteComments.n1.authorId = "person"; }]) {
    const t = building();
    setup(t);
    assert.equal((await buildTicket(p, entry, t.deps)).kind, "built");
    assert.ok(t.w.agentInputs[0].prompt.includes("WAVE NOTES\nNo wave notes.\n"));
  }
  const t = building();
  t.w.fail.add("getComment");
  await buildTicket(p, entry, t.deps);
  assert.ok(t.w.logs.includes("reading the wave notes"));
});

test("untriaged ticket: triage first; needs-info: question comment, restored, set-aside", async () => {
  const t = building();
  t.w.tickets[uuid(2)].comments = [];
  t.w.triage = async () => ({ status: "needs-info", notes: "Notes.", questions: "Which color?" });
  assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("set-aside"));
  assert.deepEqual(t.w.calls, [
    "save:SPEC-2:false", "state:SPEC-2:prog", `prepare:factory-triage:${SPEC_BRANCH}`, "triage:factory-triage",
    "comment:SPEC-2", "state:SPEC-2:todo", "comment:SPEC-2", "response", "save:SPEC-2:true",
  ]);
  assert.equal(t.w.tickets[uuid(2)].comments.at(-1)!.body, outcomeComment("question", "Which color?"));
  assert.equal(t.w.activities.at(-1)!.body, SET_ASIDE_FOR_WAVE);
  const prompt = t.w.agentInputs[0].prompt;
  assert.equal(t.w.agentInputs[0].kind, "triage");
  assert.ok(prompt.includes("WAVE NOTES\nCall it blockedOn.\n"));
  assert.ok(prompt.includes("SPEC\nIdentifier: SPEC-1\nTitle: The spec\n\nDescription:\nBuild it all.\n"));
});

test("untriaged ticket, triaged ready: triage, implement and review get the same spec and notes, read once", async () => {
  const t = building();
  t.w.tickets[uuid(2)].comments = [];
  let reads = 0;
  const getComment = t.deps.linear.getComment;
  t.deps.linear.getComment = async (id) => { reads++; return getComment(id); };
  assert.equal((await buildTicket(p, entry, t.deps)).kind, "built");
  assert.deepEqual(t.w.agentInputs.map((a) => a.kind), ["triage", "implement", "review"]);
  for (const { prompt } of t.w.agentInputs) {
    assert.ok(prompt.includes("WAVE NOTES\nCall it blockedOn.\n"));
    assert.ok(prompt.includes("Identifier: SPEC-1\nTitle: The spec\n\nDescription:\nBuild it all."));
  }
  assert.equal(reads, 1);
});

test("notes not readable: triage still runs, without notes", async () => {
  const t = building();
  t.w.tickets[uuid(2)].comments = [];
  t.w.fail.add("getComment");
  t.w.triage = async () => ({ status: "needs-info", notes: "Notes.", questions: "Which color?" });
  assert.equal((await buildTicket(p, entry, t.deps)).kind, "set-aside");
  assert.ok(t.w.agentInputs[0].prompt.includes("WAVE NOTES\nNo wave notes.\n"));
  assert.ok(t.w.logs.includes("reading the wave notes"));
});

test("blocked or failed: comment, restored, set-aside", async () => {
  const b = building();
  b.w.implement = async () => ({ status: "blocked", question: "Which API?" });
  b.w.newCommits = 0;
  assert.deepEqual(await buildTicket(p, entry, b.deps), outcome("set-aside"));
  assert.equal(b.w.tickets[uuid(2)].comments.at(-1)!.body, outcomeComment("question", "Which API?"));
  assert.ok(!b.w.calls.some((c) => c.startsWith("push:")));

  const f = building();
  f.w.implement = async () => { throw new Error("secret"); };
  assert.deepEqual(await buildTicket(p, entry, f.deps), outcome("set-aside"));
  assert.equal(f.w.tickets[uuid(2)].comments.at(-1)!.body, outcomeComment("failed", FAILED.runError));
  assert.deepEqual(f.w.calls.slice(-5), [`push:${T2}`, "state:SPEC-2:todo", "comment:SPEC-2", "response", "save:SPEC-2:true"]);
});

test("triage human or wontfix: their own labels; already-implemented and cannot-reproduce read apart from rejected", async () => {
  const cases = [
    [{ status: "human", brief: "## Agent Brief\n\nB.", reason: "Needs a designer." }, outcomeComment("human", "Needs a designer.")],
    [{ status: "wontfix", why: "rejected", explanation: "Out of scope." }, outcomeComment("wontfix", `${WONTFIX_TEXT.rejected}\n\nOut of scope.`)],
    [{ status: "wontfix", why: "already-implemented", explanation: "Billing does it." }, outcomeComment("wontfix", `${WONTFIX_TEXT["already-implemented"]}\n\nBilling does it.`)],
    [{ status: "wontfix", why: "cannot-reproduce", explanation: "Tried it; works." }, outcomeComment("wontfix", `${WONTFIX_TEXT["cannot-reproduce"]}\n\nTried it; works.`)],
  ] as const;
  for (const [result, body] of cases) {
    const t = building();
    t.w.tickets[uuid(2)].comments = [];
    t.w.triage = async () => result;
    assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("set-aside"));
    assert.equal(t.w.tickets[uuid(2)].comments.at(-1)!.body, body);
    assert.equal(t.w.tickets[uuid(2)].state.id, "todo");
  }
});

test("push refused for a workflow change: failed comment says why and carries the patch", async () => {
  const b = building();
  b.w.fail.add("push");
  b.w.workflowPatch = "--- a/.github/workflows/ci.yml";
  assert.deepEqual(await buildTicket(p, entry, b.deps), outcome("set-aside"));
  const body = b.w.tickets[uuid(2)].comments.at(-1)!.body;
  assert.ok(body.startsWith(outcomeComment("failed", `${FAILED.ticketPushFailed}\n\n${WORKFLOW_NOTE}`)));
  assert.ok(body.endsWith("```diff\n--- a/.github/workflows/ci.yml\n```"));
});

test("the outcome comment fails: ticket restored first, still set-aside", async () => {
  const t = building();
  t.w.implement = async () => ({ status: "blocked", question: "Which API?" });
  t.w.fail.add("comment");
  assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("set-aside"));
  assert.equal(t.w.tickets[uuid(2)].state.id, "todo");
  assert.deepEqual(t.w.outcomes, [outcome("set-aside")]);
  assert.ok(t.w.logs.includes("posting the outcome"));
});

test("the restore fails: outcome still written, not reported, flagged so the job fails and cleanup retries", async () => {
  const t = building();
  t.w.implement = async () => { t.w.fail.add("setState"); return { status: "blocked", question: "Which API?" }; };
  t.w.newCommits = 0;
  assert.deepEqual(await buildTicket(p, entry, t.deps), { ...outcome("set-aside"), restoreFailed: true });
  assert.deepEqual(t.w.outcomes, [outcome("set-aside")]);
  assert.ok(!t.w.saved.some((s) => s.reported));
  assert.deepEqual(t.w.calls.slice(-3), ["state:SPEC-2:todo", "comment:SPEC-2", "response"]);
});

test("retry of an existing ticket branch: spec tip merged in; conflict: prompt says merge first", async () => {
  for (const clean of [true, false]) {
    const t = building();
    t.w.remote.add(T2);
    if (!clean) t.w.mergeOk[`refs/remotes/origin/${SPEC_BRANCH}`] = false;
    assert.equal((await buildTicket(p, entry, t.deps)).kind, "built");
    assert.deepEqual(t.w.calls.slice(2, 5), [
      `prepare:${T2}:${SPEC_BRANCH}`, `merge:${T2}<refs/remotes/origin/${SPEC_BRANCH}`, clean ? `implement:${T2}` : `track:${SPEC_BRANCH}`,
    ]);
    assert.equal(t.w.agentInputs[0].prompt.includes(`Merge this branch first: ${SPEC_BRANCH}`), !clean);
  }
});

test("retry, clean spec-tip merge and no new commits: the merge is pushed when the branch is ahead of origin", async () => {
  for (const ahead of [1, 0]) {
    const t = building();
    t.w.remote.add(T2);
    t.w.newCommits = 0;
    t.w.ahead = ahead;
    assert.equal((await buildTicket(p, entry, t.deps)).kind, "built");
    assert.equal(t.w.calls.includes(`push:${T2}`), ahead > 0);
  }
});

test("retry of a built ticket that is In Progress: prior state is the team's first unstarted state", async () => {
  const t = building();
  const LATER = { id: "later", name: "Later", type: "unstarted", position: 1.5 };
  t.w.tickets[uuid(2)].teamStates = [LATER, ...t.w.tickets[uuid(2)].teamStates];
  t.w.tickets[uuid(2)].state = IN_PROGRESS;
  assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("built"));
  assert.equal(t.w.saved[0].todoStateId, "todo");
});

test("stop on the spec during the build: partial commits pushed, restored, stopped", async () => {
  const t = building();
  t.w.implement = async () => {
    t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z";
    await t.w.advance(2 * MIN);
    assert.equal(t.w.agentSignal?.aborted, true);
    throw new Error("aborted");
  };
  assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("stopped"));
  assert.deepEqual(t.w.calls.slice(-3), [`push:${T2}`, "state:SPEC-2:todo", "save:SPEC-2:true"]);
  assert.ok(!t.w.calls.some((c) => c.startsWith("comment:")));

  // A person moving this one ticket stops its builder too.
  const m = building();
  m.w.implement = async () => {
    m.w.tickets[uuid(2)].state = TODO;
    await m.w.advance(2 * MIN);
    throw new Error("aborted");
  };
  assert.deepEqual(await buildTicket(p, entry, m.deps), outcome("stopped"));
  assert.ok(!m.w.calls.includes("state:SPEC-2:todo")); // the person's move stands
});

test("spec already stopped: stopped, no writes", async () => {
  const cases: ((t: ReturnType<typeof building>) => void)[] = [
    (t) => { t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z"; },
    (t) => { t.w.tickets[SPEC_ID].delegateId = null; },
    (t) => { t.w.tickets[SPEC_ID].state = TODO; },
  ];
  for (const stop of cases) {
    const t = building();
    stop(t);
    assert.deepEqual(await buildTicket(p, entry, t.deps), outcome("stopped"));
    assert.deepEqual(t.w.calls, []);
    assert.deepEqual(t.w.outcomes, [outcome("stopped")]);
  }
});

test("outcome file holds ids and a fixed kind only", async () => {
  const t = building();
  Object.assign(t.w.tickets[uuid(2)], { title: HOSTILE, description: HOSTILE });
  t.w.tickets[SPEC_ID].title = HOSTILE;
  await buildTicket(p, entry, t.deps);
  const json = JSON.stringify(t.w.outcomes);
  for (const part of HOSTILE.split(/\s+/)) assert.ok(!json.includes(part), part);
  assert.match(json, /^[\w\-":,{}\[\]. ]*$/);
});

test("a wontfix comment starts with its header and the fixed reason", async () => {
  const t = building();
  t.w.tickets[uuid(2)].comments = [];
  t.w.triage = async () => ({ status: "wontfix", why: "cannot-reproduce", explanation: "Tried it; works." });
  await buildTicket(p, entry, t.deps);
  assert.ok(t.w.tickets[uuid(2)].comments.at(-1)!.body.startsWith(`*Won't do*\n\n${WONTFIX_TEXT["cannot-reproduce"]}`));
});

test("a builder's check-in and milestones name its ticket; it never writes the checklist", async () => {
  const t = building();
  t.w.tickets[uuid(2)].comments = [];
  t.deps.progress = createProgress({
    linear: t.deps.linear, sessionId: payload.sessionId, redact: (s) => s, now: () => t.w.time, log: t.deps.log,
    after: () => () => {}, prefix: "SPEC-2: ",
  });
  t.w.implement = async () => { await t.w.advance(25 * MIN); return { status: "done", summary: "Built it.", checks: [] }; };
  await buildTicket(p, entry, t.deps);
  assert.deepEqual(t.w.activities.map((a) => [a.type, a.body]), [
    ["response", `SPEC-2: ${TRIAGED_IMPLEMENTING}`],
    ["thought", `SPEC-2: ${stillWorking(20)}`],
    ["response", `SPEC-2: ${BUILT_FOR_WAVE}`],
  ]);
  assert.deepEqual(t.w.plans, []);
  assert.deepEqual(t.w.summaries, []);
});

// --- one sandbox per job ---

test("sandbox: triage, implement and review in one build job install once, on the triage branch, then switch to the ticket branch", async () => {
  const t = building();
  t.w.tickets[uuid(2)].comments = [];
  // The fake sandbox hands each station to the world's own agents, on the branch it is checked out on.
  const { runTriage, runImplement, runReview } = t.deps;
  const sb = { creates: [] as string[], checkouts: [] as string[], closes: 0, branch: "" };
  const box: Box = {
    run: async ({ model, prompt, signal }) => {
      // Review shares implement's model, so it is told apart by its prompt.
      const station = prompt.startsWith("Review the change") ? runReview : model === TRIAGE_MODEL ? runTriage : runImplement;
      const r = await (station as typeof runImplement)({ branch: sb.branch, prompt, signal });
      return { stdout: `<result>${JSON.stringify(r)}</result>`, sessionId: null };
    },
    resume: async () => { throw new Error("not resumed"); },
    exec: async (c) => {
      const to = /checkout -q '(.*)' --/.exec(c)?.[1];
      if (to) { sb.checkouts.push(to); sb.branch = to; }
      return { stdout: c.includes("rev-parse") ? `${sb.branch}\n` : "", stderr: "", exitCode: 0 };
    },
    close: async () => { sb.closes++; return {}; },
  };
  const session = createJobSandbox({
    open: async (branch) => { sb.creates.push(branch); sb.branch = branch; return box; }, now: t.deps.now, log: t.deps.log,
  });
  const deps = { ...t.deps, ...stationsIn(session) };
  assert.deepEqual(await withSandbox(session, () => buildTicket(p, entry, deps)), outcome("built"));
  assert.deepEqual(sb, { creates: ["factory-triage"], checkouts: [T2, T2], closes: 1, branch: T2 });
  assert.deepEqual(t.w.calls.filter((c) => /^(prepare|triage|implement|review|push):/.test(c)), [
    `prepare:factory-triage:${SPEC_BRANCH}`, "triage:factory-triage", `prepare:${T2}:${SPEC_BRANCH}`, `implement:${T2}`, `review:${T2}`, `push:${T2}`,
  ]);
});
