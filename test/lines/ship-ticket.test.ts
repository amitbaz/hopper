import { test } from "node:test";
import assert from "node:assert/strict";
import { getSession, type Activity, type PlanStep } from "../../src/agent-session.ts";
import { payloadSchema, type RunState } from "../../src/foreman.ts";
import { renderLedger, type Decision } from "../../src/ledger.ts";
import type { Gql, State, Ticket } from "../../src/linear.ts";
import { alreadyTaken } from "../../src/lines/linger.ts";
import { shipTicket, type ShipTicketDeps } from "../../src/lines/ship-ticket.ts";
import { createDiagnostics } from "../../src/diagnostics.ts";
import { createProgress } from "../../src/progress.ts";
import { buildFixPrompt, buildReplyPrompt } from "../../src/prompt.ts";
import type { SavedSession } from "../../src/saved-session.ts";
import { describeError } from "../../src/safe-error.ts";
import { createJobSandbox, stationsIn, withSandbox, type Box } from "../../src/sandbox.ts";
import type { PrText } from "../../src/pr-body.ts";
import type { Finding, ReviewEnd, ReviewResult } from "../../src/stations/review.ts";
import { TRIAGE_HEADER } from "../../src/stations/triage.ts";
import type { WorkResult } from "../../src/stations/work.ts";
import {
  CI_NOTE, FAILED, HEADLINE, LINK, LIVE, PR_SETTING, RAN, REPLY_TAKEN, REQUEST_TAKEN, REVIEW_SAID, SAFE, resultEvidence, TAKE_ALL, TRIAGED_IMPLEMENTING, WORKFLOW_NOTE,
  WORKFLOW_NOTE_TOO_LARGE, closing, decideBody, failure, handOff, reviewOpenNote, reviewStep, stillWorking,
} from "../../src/voice.ts";

const ME = "app-user";
const TODO: State = { id: "todo", name: "Todo", type: "unstarted", position: 1 };
const IN_PROGRESS: State = { id: "prog", name: "In Progress", type: "started", position: 2 };
const IN_REVIEW: State = { id: "rev", name: "In Review", type: "started", position: 3 };
const DONE_STATE: State = { id: "done", name: "Done", type: "completed", position: 4 };
const TRIAGE: State = { id: "triage", name: "Triage", type: "triage", position: -1 };
const BACKLOG: State = { id: "backlog", name: "Backlog", type: "backlog", position: 0 };
const ALL = [TRIAGE, BACKLOG, TODO, IN_PROGRESS, IN_REVIEW, DONE_STATE];
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const MIN = 60_000;
const SESSION = "0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6";

const payload = {
  issueId: "5f0c7a52-6f0e-4c6e-9b8b-0d7f0b8f1a01",
  issueIdentifier: "ABC-1",
  sessionId: "5f0c7a52-6f0e-4c6e-9b8b-0d7f0b8f1a02",
  requestedAt: "2026-12-01T09:59:00.000Z",
};
const RUN_URL = "https://github.com/acme/app/actions/runs/1";
const PR_URL = "https://github.com/acme/app/pull/7";
const DONE: WorkResult = { status: "done", headline: "it works", summary: "Summary.", checks: [], brief: "Brief.", decisions: [] };
const PICK: Decision = { by: "you", open: true, text: "Poll from the job", why: "Nothing new to set up" };
const ASK: WorkResult = { status: "ask", lead: "One call is yours before I build.", brief: "Asked.", decisions: [PICK] };
const verdict = (v: "ready" | "needs-info" | "human" | "wontfix", more: object = {}): WorkResult =>
  ({ status: "verdict", verdict: v, headline: "verdict given", message: `Message for ${v}.`, brief: "Triage brief.", decisions: [], ...more });
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const APPROVED: ReviewEnd = { status: "approved", rounds: 1, open: [], notes: [] };
// One raw stream-json line of the agent's output.
const assistant = (...content: object[]) => JSON.stringify({ type: "assistant", message: { content } });
const use = (name: string, input: object) => ({ type: "tool_use", name, input });

// The one secret value the fakes know; agent text carrying it must reach Linear redacted.
const redact = (s: string) => s.replaceAll("sk-ant-SECRET", "[redacted]");

// Records writes in order; reads are left out so the lists stay readable.
function world() {
  const calls: string[] = [];
  const activities: (Activity & { at: number })[] = [];
  const saved: RunState[] = [];
  const timers = new Set<{ ms: number; next: number; fn: () => void; once?: true }>();
  const w = {
    calls, activities, saved, timers,
    plans: [] as PlanStep[][],
    summaries: [] as string[],
    actions: [] as { action: string; parameter: string; result?: string; ephemeral?: boolean; at: number }[],
    links: [] as string[],
    time: T0,
    newCommits: 1,
    ahead: 1, // of the default branch
    exists: false,
    workflowPatch: null as string | null,
    logs: [] as string[],
    tokens: [] as (string | undefined)[],
    left: false,
    fail: new Set<string>(),
    agentSignal: undefined as AbortSignal | undefined,
    workInputs: [] as { branch: string; prompt: string; resume?: string; restore?: { dir: string; transcript: string } }[],
    prInput: undefined as { branch: string; prompt: string } | undefined,
    prArgs: [] as { title: string; body: string }[],
    head: HEAD_SHA,
    comments: [] as string[],
    edits: [] as { id: string; body: string }[],
    moves: [] as { from: State; at: number }[],
    ticket: {
      id: payload.issueId, identifier: "ABC-1", title: "Add it", description: "Please `!id` $(id)",
      url: "u", branchName: "amy/abc-1-add-it", delegateId: ME as string | null, parent: null, blockers: [], state: TODO, teamStates: ALL,
      labels: [{ name: "acme/app", parent: "repo" }],
      comments: [],
    } as Ticket,
    session: { stopRequestedAt: null as string | null, dismissedAt: null as string | null,
      messages: [] as { from: "person" | "agent"; body: string; at: string }[], taken: [] as string[] },
    pr: null as { number: number; state: "OPEN" | "CLOSED" | "MERGED" } | null,
    agent: async (_a: { prompt: string; resume?: string }): Promise<WorkResult> => DONE,
    sessionOut: SESSION as string | null,
    review: async (): Promise<ReviewResult> => ({ findings: [] }),
    runPrHook: () => {},
    onSleep: () => {},
    prText: { title: "Title", why: "Why.", summary: "", decisions: "", mergeDanger: "**Door:** two-way" } as PrText,
    // Runs the timers minute by minute, as the clock would.
    async advance(ms: number) {
      const end = w.time + ms;
      while (w.time < end) {
        w.time += MIN;
        for (const t of [...timers]) if (t.next <= w.time) { if (t.once) timers.delete(t); t.next += t.ms; t.fn(); }
        await new Promise((r) => setImmediate(r));
      }
    },
    async untilAborted(ms: number) {
      await w.advance(ms);
      assert.equal(w.agentSignal?.aborted, true, "agent signal should be aborted");
      throw new Error("aborted");
    },
  };
  const hit = (name: string, label = name) => {
    calls.push(label);
    if (w.fail.has(name)) throw new Error(`secret detail from ${name}`);
  };
  const deps: ShipTicketDeps = {
    linear: {
      appUserId: async () => ME,
      getTicket: async () => { if (w.fail.has("getTicket")) throw new Error("x"); return structuredClone(w.ticket); },
      getChildren: async () => [],
      getComment: async () => ({ body: "", authorId: null }),
      getSession: async () => structuredClone(w.session),
      leftStartedAfter: async (_id, since) => {
        assert.equal(since, payload.requestedAt); return w.left;
      },
      setState: async (_id, stateId) => {
        hit("setState", `state:${stateId}`);
        w.moves.push({ from: w.ticket.state, at: w.time });
        w.ticket.state = ALL.find((s) => s.id === stateId)!;
      },
      clearDelegate: async () => { hit("clearDelegate"); w.ticket.delegateId = null; },
      addEyes: async () => hit("eyes"),
      updateComment: async (id, body) => { hit("edit"); w.edits.push({ id, body }); },
      postComment: async (_id, body) => {
        hit("comment");
        w.comments.push(body);
        const id = `c${w.ticket.comments.length + 1}`;
        w.ticket.comments.push({ id, author: "factory", authorId: ME, authorUrl: null, body, createdAt: "2026-12-01T10:01:00.000Z" });
        return id;
      },
      removeLabel: async () => {},
      addLink: async (_s, label, url) => { assert.ok(url === RUN_URL || url === PR_URL); hit("link"); w.links.push(`${label} ${url}`); },
      postActivity: async (_s, a) => {
        hit(a.type);
        activities.push({ ...a, at: w.time });
        if (a.type === "thought" && (a.body === REPLY_TAKEN || a.body === REQUEST_TAKEN)) w.session.taken.push(new Date(w.time).toISOString());
      },
      postAction: async (_s, a) => { if (w.fail.has("action")) throw new Error("secret"); w.actions.push({ ...a, at: w.time }); },
      setPlan: async (_s, plan) => { if (w.fail.has("plan")) throw new Error("secret"); w.plans.push(plan); },
      setSummary: async (_s, summary) => { if (w.fail.has("summary")) throw new Error("secret"); w.summaries.push(summary); },
    },
    progress: undefined as never,
    git: {
      lookBranch: (branch) => ({ exists: (w.exists || w.pr !== null) && branch === w.ticket.branchName, pr: branch === w.ticket.branchName ? w.pr : null }),
      exists: () => w.exists,
      head: async () => w.head,
      mergeBase: async () => BASE_SHA,
      resetBranch: async () => {},
      prepareBranch: async (c) => { hit("prepare", `prepare:${c.branch}`); return "start-sha"; },
      countCommits: async (start) => { if (start === null) return w.ahead; assert.equal(start, "start-sha"); return w.newCommits; },
      push: async (branch, token) => { w.tokens.push(token); hit("push", `push:${branch}`); },
      workflowPatch: async () => w.workflowPatch ?? null,
      track: async () => {},
      merge: async () => true,
      trailers: async () => [],
      contains: async () => false,
      deleteRemote: async () => {},
      dispatch: async () => {},
    },
    pr: {
      create: async ({ branch, ...a }, token) => {
        w.tokens.push(token); w.prArgs.push(a); hit("create"); assert.equal(branch, w.ticket.branchName); assert.match(a.body, /Closes ABC-1$/); return PR_URL;
      },
      update: async (n, a, token) => { w.tokens.push(token); w.prArgs.push(a); hit("update", `update:${n}`); assert.match(a.body, /Closes ABC-1$/); return PR_URL; },
    },
    runWork: async ({ signal, resume, restore, ...input }) => {
      w.agentSignal = signal;
      w.workInputs.push(resume === undefined ? input : restore === undefined ? { ...input, resume } : { ...input, resume, restore });
      hit("work", resume === undefined ? "work" : "resume");
      return { result: await w.agent({ prompt: input.prompt, resume }), sessionId: w.sessionOut };
    },
    runReview: async ({ signal }) => { w.agentSignal = signal; hit("review"); return w.review(); },
    runPr: async ({ signal, ...input }) => { w.agentSignal = signal; w.prInput = input; hit("write-pr"); w.runPrHook(); return w.prText; },
    state: { write: (s) => { saved.push({ ...s }); calls.push(`save:${s.reported}`); } },
    repo: "acme/app",
    runUrl: RUN_URL,
    now: () => w.time,
    every: (ms, fn) => { const t = { ms, next: w.time + ms, fn }; timers.add(t); return () => { timers.delete(t); }; },
    redact,
    lingerMs: 15 * MIN,
    sleep: async (ms) => { w.time += ms; w.onSleep(); await new Promise((r) => setImmediate(r)); },
    log: (step) => { w.logs.push(step); },
  };
  deps.progress = createProgress({
    linear: deps.linear, sessionId: payload.sessionId, redact,
    now: () => w.time, log: deps.log,
    after: (ms, fn) => { const t = { ms, next: w.time + ms, fn, once: true as const }; timers.add(t); return () => { timers.delete(t); }; },
  });
  return { ...w, w, deps, run: () => shipTicket(payload, deps), last: () => activities.at(-1)! };
}
type World = ReturnType<typeof world>;

const BRANCH = "amy/abc-1-add-it";
const START = ["save:false", "eyes", "link", `prepare:${BRANCH}`, "work"];
// A done run: one review that passes, then the PR writer.
const REVIEWED = [...START, "review", "write-pr"];
// After the PR writer: push, PR, its link, the ledger, In Review and the hand-off.
const DELIVERED = [`push:${BRANCH}`, "create", "link", "comment", "state:rev", "response", "save:true"];
const HANDED_OFF = handOff("Summary.", { open: 0, prUrl: PR_URL, ciNote: "" });
const STOPPED = closing({ kind: "stopped" }, { note: "", runUrl: RUN_URL }).body;
const withApp = (t: World, fail = false) => {
  t.deps.appToken = async () => { t.w.calls.push("mint"); if (fail) throw new Error("secret detail"); return "ghs_app"; };
};
// The agent's first file edit, as its stream shows it.
const edit = (t: World) => t.deps.progress.live(assistant(use("Edit", { file_path: "src/a.ts" })));
const posts = (t: World) => t.activities.filter((a) => a.type !== "thought");
// The person replies once, during the linger.
const replyOnce = (t: World, body: string) => () => {
  if (!t.w.session.messages.some((m) => m.from === "person")) t.w.session.messages.push({ from: "person", body, at: new Date(t.w.time).toISOString() });
};
const STEPS = new Set(["::group::Work", "::group::Review", "::group::Pull request", "::endgroup::", "running the agent",
  "running the reviewer", "no time for the review", "no time for a fix round", "running a fix round", "running the PR writer",
  "the PR writer moved the branch", "the run", "pushing", "opening the pull request", "resuming the saved session",
  "reading the saved session", "saving the session"]);
const fixedLogs = (t: World) => { for (const l of t.logs) assert.ok(STEPS.has(l), `unexpected log: ${l}`); };

// --- starting ---

test("conditions unmet at start: skipped, logs a fixed reason", async () => {
  const t = world();
  t.w.ticket.state = IN_PROGRESS;
  assert.equal(await t.run(), "skipped");
  assert.deepEqual(t.calls, []);
  assert.deepEqual(t.logs, ["skipped: the ticket does not meet the start conditions"]);
});

test("label names another repo: skipped, no writes", async () => {
  const t = world();
  t.w.ticket.labels[0].name = "acme/other";
  assert.equal(await t.run(), "skipped");
  assert.deepEqual(t.calls, []);
  assert.deepEqual(t.logs, ["skipped: the repo label names another repository"]);
});

test("repo:Acme/App in acme/app runs", async () => {
  const t = world();
  t.w.ticket.labels[0] = { name: "repo:Acme/App", parent: null };
  assert.equal(await t.run(), "done");
});

test("a run queued behind one that ended: skipped, no writes", async () => {
  const t = world();
  t.w.left = true;
  assert.equal(await t.run(), "skipped");
  assert.deepEqual(t.calls, []);
  assert.deepEqual(t.logs, ["skipped: this request is older than the last run's end"]);
});

test("a reply the linger already took is skipped with no writes", async () => {
  const t = world();
  t.w.session.messages = [{ from: "person", body: "1: keep it", at: payload.requestedAt }];
  t.w.session.taken = ["2026-12-01T09:59:02.000Z"];
  assert.equal(await t.run(), "skipped");
  assert.deepEqual(t.calls, []);
  assert.deepEqual(t.logs, ["skipped: the reply was already answered"]);
});

for (const key of ["stopRequestedAt", "dismissedAt"] as const) {
  test(`${key} while queued: removes the delegate, says so and starts nothing`, async () => {
    const t = world();
    t.w.session[key] = "2026-12-01T09:59:30.000Z";
    assert.equal(await t.run(), "stopped");
    assert.deepEqual(t.calls, ["clearDelegate", "response"]);
    assert.equal(t.last().body, STOPPED);
  });
}

test("stopped while queued, delegated to someone else since the first read: delegate kept", async () => {
  const t = world();
  t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  const real = t.deps.linear.getTicket;
  t.deps.linear.getTicket = async (id) => { const seen = await real(id); t.w.ticket.delegateId = "other"; return seen; };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, ["response"]);
});

test("stopped while queued, removing the delegate fails: no closing message, failed, not reported", async () => {
  const t = world();
  t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  t.w.fail.add("clearDelegate");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, ["clearDelegate"]);
  assert.equal(t.saved.some((s) => s.reported), false);
});

test("a stop from before this request does not count", async () => {
  const t = world();
  t.w.session.stopRequestedAt = "2026-12-01T09:58:59.000Z";
  assert.equal(await t.run(), "done");
});

test("a dismissal from before this request does not count", async () => {
  const t = world();
  t.w.session.dismissedAt = "2026-12-01T09:58:59.000Z";
  assert.equal(await t.run(), "done");
});

test("👀 and the run link are best-effort", async () => {
  const t = world();
  for (const f of ["eyes", "link"]) t.w.fail.add(f);
  assert.equal(await t.run(), "done");
});

test("a team with no started state: no state changes, run continues", async () => {
  const t = world();
  t.w.ticket.teamStates = [TODO, DONE_STATE];
  t.w.agent = async () => { edit(t); return DONE; };
  assert.equal(await t.run(), "done");
  assert.equal(t.calls.some((c) => c.startsWith("state:")), false);
  assert.equal(t.saved[0].inProgressStateId, null);
});

// --- the job card and the thread ---

test("just do it: the only thread post is the hand-off, the plan comes from TodoWrite, the ticket ends In Review", async () => {
  const t = world();
  const todo = (status: string) => assistant(use("TodoWrite", { todos: [
    { content: "shout() added to `src/greet.ts`", status: "completed", activeForm: "Adding shout()" },
    { content: "Tests for shout()", status, activeForm: "Writing tests for shout()" },
  ] }));
  t.w.agent = async () => {
    t.deps.progress.live(todo("in_progress"));
    edit(t);
    t.deps.progress.live(todo("completed"));
    return DONE;
  };
  assert.equal(await t.run(), "done");
  assert.deepEqual(posts(t).map((a) => [a.type, a.body]), [["response", HANDED_OFF]]);
  assert.ok(!t.activities.some((a) => a.body === TRIAGED_IMPLEMENTING));
  assert.deepEqual(t.w.plans.at(-1), [
    { content: "shout() added to src/greet.ts", status: "completed" },
    { content: "Tests for shout()", status: "completed" },
    { content: reviewStep(APPROVED), status: "completed" },
  ]);
  assert.deepEqual(t.w.summaries, [HEADLINE.reading, HEADLINE.building("Writing tests for shout()"), HEADLINE.prReady("it works")]);
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("card freshness: a new job clears the last job's plan before its first TodoWrite", async () => {
  const t = world();
  t.w.agent = async () => { assert.deepEqual(t.w.plans, [[]]); return DONE; };
  assert.equal(await t.run(), "done");
});

test("card freshness: a triage or discussion never says Building", async () => {
  for (const result of [verdict("ready"), { status: "answer", answer: "B.", decisions: [] } as WorkResult]) {
    const t = world();
    t.w.agent = async () => {
      t.deps.progress.live(assistant(use("TodoWrite", { todos: [{ content: "Read the code", status: "in_progress", activeForm: "Reading the code" }] })));
      return result;
    };
    await t.run();
    assert.ok(!t.w.summaries.some((s) => s.startsWith("Building")), JSON.stringify(t.w.summaries));
  }
});

test("card freshness: a taken reply leaves the round's decisions pending until the resumed result reports them", async () => {
  const t = world();
  const seen: PlanStep[][] = [];
  t.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    seen.push(t.w.plans.at(-1)!);
    edit(t);
    return { ...DONE, decisions: [{ ...PICK, open: false }] };
  };
  t.w.review = async () => { seen.push(t.w.plans.at(-1)!); return { findings: [] }; };
  t.w.onSleep = replyOnce(t, TAKE_ALL);
  assert.equal(await t.run(), "done");
  assert.deepEqual(seen, [
    [{ content: "You decide: Poll from the job", status: "pending" }],
    [{ content: "You decided: Poll from the job", status: "completed" }],
  ]);
});

test("build and flag: the review result, then I decided entries in the plan, the ledger comment written once, the hand-off leads with the calls", async () => {
  const t = world();
  const flagged: Decision = { by: "me", open: false, text: "Kept the old name", why: "Callers use it" };
  const decided: Decision = { by: "you", open: false, text: "Poll from the job", why: "Nothing to set up" };
  t.w.agent = async () => ({ ...DONE, decisions: [decided, flagged] });
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.w.plans.at(-1), [
    { content: reviewStep(APPROVED), status: "completed" },
    { content: "You decided: Poll from the job", status: "completed" },
    { content: "I decided: Kept the old name", status: "completed" },
  ]);
  assert.deepEqual(t.w.comments, [renderLedger([decided, flagged], "Brief.")]);
  assert.deepEqual(t.w.edits, []);
  assert.equal(t.last().body, `Summary.\n\n- I decided: Kept the old name\n\nReady for review: ${PR_URL}`);
  // The PR writer gets every decision, so the PR flags them too.
  assert.ok(t.w.prInput!.prompt.includes("- I decided: Kept the old name. Callers use it"));
});

test("ask, reply within the linger: one elicitation with Take all my picks, REPLY_TAKEN, resume with the reply, then done", async () => {
  const t = world();
  t.w.agent = async ({ resume }) => { edit(t); return resume === undefined ? ASK : DONE; };
  const reply = "1: use a Durable Object `$(id)`";
  t.w.onSleep = () => {
    if (!t.w.session.messages.length) t.w.session.messages.push({ from: "person", body: reply, at: new Date(t.w.time).toISOString() });
  };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...START, "state:prog", `push:${BRANCH}`, "comment", "state:todo", "elicitation", "thought", "resume", "state:prog",
    "review", "write-pr", `push:${BRANCH}`, "create", "link", "edit", "state:rev", "response", "save:true"]);
  assert.deepEqual(t.activities.filter((a) => a.type === "elicitation").map(({ at: _, ...a }) => a),
    [{ type: "elicitation", body: decideBody(ASK.lead, [PICK]), options: [{ label: TAKE_ALL, value: TAKE_ALL }] }]);
  const taken = t.activities.find((a) => a.body === REPLY_TAKEN)!;
  assert.equal(taken.type, "thought");
  assert.notEqual(taken.ephemeral, true);
  assert.equal(t.w.workInputs[1].resume, SESSION);
  assert.equal(t.w.workInputs[1].branch, BRANCH);
  assert.ok(t.w.workInputs[1].prompt.includes(reply));
  assert.ok(t.w.summaries.includes(HEADLINE.decide(1, "10:15 UTC")));
  // The ledger is posted when the job pauses and edited in place when it ends.
  assert.deepEqual(t.w.comments, [renderLedger([PICK], "Asked.")]);
  assert.deepEqual(t.w.edits, [{ id: "c1", body: renderLedger([], "Brief.") }]);
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("the reviewer sees the question and the reply the job took during the linger", async () => {
  const t = world();
  const decided: Decision[] = [{ by: "you", open: false, text: "Poll from the job", why: "Nothing new to set up" }];
  t.w.agent = async ({ resume }) => { edit(t); return resume === undefined ? ASK : { ...DONE, decisions: decided }; };
  const reviewed: string[] = [];
  const review = t.deps.runReview;
  t.deps.runReview = async (a) => { reviewed.push(a.prompt); return review(a); };
  t.w.onSleep = replyOnce(t, TAKE_ALL);
  assert.equal(await t.run(), "done");
  assert.ok(reviewed[0].includes(`--- Person\n${TAKE_ALL}`), reviewed[0]);
  assert.ok(reviewed[0].includes(`--- Agent\n${decideBody(ASK.lead, [PICK])}`), reviewed[0]);
  // The reviewer works from the brief and the decisions as they stand, the person's answer included.
  assert.ok(reviewed[0].includes(renderLedger(decided, DONE.brief)), reviewed[0]);
});

test("ask, no reply: headline says reply any time, result asked, partial commits pushed, state restored", async () => {
  const t = world();
  t.w.agent = async () => { edit(t); return ASK; };
  assert.equal(await t.run(), "asked");
  assert.deepEqual(t.calls, [...START, "state:prog", `push:${BRANCH}`, "comment", "state:todo", "elicitation", "save:true"]);
  assert.deepEqual(posts(t).map((a) => a.type), ["elicitation"]);
  assert.deepEqual(t.w.summaries, [HEADLINE.reading, HEADLINE.decide(1, "10:15 UTC"), HEADLINE.decideLater(1)]);
  // The open decision stays on the card while the person decides.
  assert.deepEqual(t.w.plans.at(-1), [{ content: "You decide: Poll from the job", status: "inProgress" }]);
  assert.equal(t.w.ticket.state, TODO);
  assert.equal(t.w.time, T0 + 15 * MIN);
  assert.equal(t.saved.at(-1)!.reported, true);
});

test("ask with no session id or no linger: no wait, the reply restarts from the ledger", async () => {
  for (const setup of [(t: World) => { t.w.sessionOut = null; }, (t: World) => { t.deps.lingerMs = 0; }]) {
    const t = world(); setup(t);
    t.w.agent = async () => ASK;
    assert.equal(await t.run(), "asked");
    assert.equal(t.w.time, T0);
    assert.deepEqual(t.w.summaries, [HEADLINE.reading, HEADLINE.decideLater(1)]);
  }
});

test("ask with a failing push still asks and says so", async () => {
  const t = world();
  t.deps.lingerMs = 0;
  t.w.agent = async () => ASK;
  t.w.fail.add("push");
  assert.equal(await t.run(), "asked");
  assert.equal(t.last().type, "elicitation");
  assert.equal(t.last().body, `${decideBody(ASK.lead, [PICK])}\n\n${FAILED.partialPushFailed}`);
});

test("agent text reaches Linear redacted: the answer, the decisions, the message, the summary and the brief", async () => {
  const S = "sk-ant-SECRET";
  const open: Decision = { by: "you", open: true, text: `Use ${S}`, why: `Because ${S}` };
  const flagged: Decision = { by: "me", open: false, text: `Kept ${S}`, why: `It holds ${S}` };
  const results: [WorkResult, (t: World) => void][] = [
    [{ status: "ask", lead: `Lead ${S}`, brief: `Brief ${S}`, decisions: [open] }, (t) => { t.deps.lingerMs = 0; }],
    [{ status: "answer", answer: `Answer ${S}`, decisions: [flagged] }, () => {}],
    [verdict("needs-info", { message: `Message ${S}`, brief: `Brief ${S}`, decisions: [flagged] }), () => {}],
    [{ ...DONE, headline: `done ${S}`, summary: `Summary ${S}`, brief: `Brief ${S}`, decisions: [flagged] }, () => {}],
    // A refused push carries the agent's workflow patch into the error, on the delivery push and on a partial one.
    [DONE, (t) => { t.w.fail.add("push"); t.w.workflowPatch = `+  run: echo ${S}`; }],
    [ASK, (t) => {
      t.w.fail.add("push"); t.w.workflowPatch = `+  run: echo ${S}`;
      t.w.onSleep = () => { t.w.session.stopRequestedAt ??= new Date(t.w.time).toISOString(); };
    }],
  ];
  for (const [result, setup] of results) {
    const t = world(); setup(t);
    t.w.agent = async () => result;
    await t.run();
    const sent = JSON.stringify([t.activities, t.w.comments, t.w.edits, t.w.plans, t.w.summaries, t.w.actions]);
    if (t.w.workflowPatch) assert.ok(t.last().body.includes("echo [redacted]"), t.last().body);
    assert.ok(!sent.includes(S), sent);
    assert.ok(sent.includes("[redacted]"), sent);
  }
});

test("stop during the linger: stopped message, no resume, state restored", async () => {
  const t = world();
  t.w.agent = async () => { edit(t); return ASK; };
  t.w.onSleep = () => { t.w.session.stopRequestedAt ??= new Date(t.w.time).toISOString(); };
  assert.equal(await t.run(), "stopped");
  assert.ok(!t.calls.includes("resume"));
  assert.deepEqual(t.calls, [...START, "state:prog", `push:${BRANCH}`, "comment", "state:todo", "elicitation",
    `push:${BRANCH}`, "clearDelegate", "response", "save:true"]);
  assert.equal(t.last().body, STOPPED);
  assert.equal(t.w.summaries.at(-1), HEADLINE.stopped);
  assert.equal(t.w.ticket.state, TODO);
});

test("I1: a question asked mid-round is answered, the decisions stay open, and with no second reply the job ends asked", async () => {
  const t = world();
  t.w.agent = async ({ resume }) => (resume === undefined ? ASK : { status: "answer", answer: "It survives restarts.", decisions: [PICK] });
  t.w.onSleep = replyOnce(t, "Why poll?");
  assert.equal(await t.run(), "asked");
  assert.deepEqual(posts(t).map((a) => [a.type, a.body]), [
    ["elicitation", decideBody(ASK.lead, [PICK])], ["response", "It survives restarts."],
  ]);
  // The ledger the ask wrote stands.
  assert.deepEqual(t.w.comments, [renderLedger([PICK], "Asked.")]);
  assert.deepEqual(t.w.edits, []);
  assert.deepEqual(t.w.plans.at(-1), [{ content: "You decide: Poll from the job", status: "inProgress" }]);
  assert.equal(t.w.summaries.at(-1), HEADLINE.decideLater(1));
});

test("I1: ask, a question, its answer, then Take all my picks resumes and builds", async () => {
  const t = world();
  let resumes = 0;
  t.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    if (++resumes === 1) return { status: "answer", answer: "It survives `sk-ant-SECRET` restarts.", decisions: [PICK] };
    edit(t);
    return { ...DONE, decisions: [{ ...PICK, open: false }] };
  };
  t.w.onSleep = () => {
    const people = t.w.session.messages.filter((m) => m.from === "person").length;
    const at = new Date(t.w.time).toISOString();
    if (people === 0) t.w.session.messages.push({ from: "person", body: "Why poll?", at });
    else if (people === 1 && resumes === 1) t.w.session.messages.push({ from: "person", body: TAKE_ALL, at });
  };
  assert.equal(await t.run(), "done");
  assert.deepEqual(posts(t).map((a) => [a.type, a.body]), [
    ["elicitation", decideBody(ASK.lead, [PICK])], ["response", "It survives `[redacted]` restarts."], ["response", HANDED_OFF],
  ]);
  assert.equal(t.activities.filter((a) => a.body === REPLY_TAKEN).length, 2);
  assert.deepEqual(t.w.workInputs.map((i) => i.resume), [undefined, SESSION, SESSION]);
  assert.ok(t.w.workInputs[1].prompt.includes("Why poll?"));
  assert.ok(t.w.workInputs[2].prompt.includes(TAKE_ALL));
  // The decide headline again for the second linger, and never "Answered in the thread".
  assert.equal(t.w.summaries.filter((s) => s.startsWith(HEADLINE.decideLater(1).replace("Reply any time", "I'm here until"))).length, 2);
  assert.ok(!t.w.summaries.includes(HEADLINE.answered));
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("I4: a resume that fails starts a fresh session with the reply as the request and the current ledger", async () => {
  const t = world();
  let calls = 0;
  t.w.agent = async ({ resume }) => {
    calls++;
    if (resume !== undefined) throw new Error("secret detail from the resume");
    if (calls === 1) return ASK;
    edit(t);
    return DONE;
  };
  t.w.onSleep = replyOnce(t, "1: use a Durable Object");
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.w.workInputs.map((i) => i.resume), [undefined, SESSION, undefined]);
  // The sandbox holds the branch, so the fresh session runs on it as it is: preparing it again would fail on a runner.
  assert.equal(t.calls.filter((c) => c.startsWith("prepare:")).length, 1);
  const fresh = t.w.workInputs[2].prompt;
  assert.ok(fresh.includes("REQUEST\n1: use a Durable Object"), fresh);
  assert.ok(fresh.includes(renderLedger([PICK], "Asked.")), fresh);
  assert.equal(t.last().body, HANDED_OFF);
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("I4: the fallback is tried once; a stop during the resume is not retried", async () => {
  const t = world();
  t.w.agent = async ({ resume }) => {
    if (resume !== undefined) throw new Error("x");
    if (t.w.workInputs.length === 1) return ASK;
    throw new Error("the fresh one fails too");
  };
  t.w.onSleep = replyOnce(t, "1: yes");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.w.workInputs.map((i) => i.resume), [undefined, SESSION, undefined]);

  const s = world();
  s.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    s.w.session.stopRequestedAt = new Date(s.w.time).toISOString();
    return s.untilAborted(2 * MIN);
  };
  s.w.onSleep = replyOnce(s, "1: yes");
  assert.equal(await s.run(), "stopped");
  assert.deepEqual(s.w.workInputs.map((i) => i.resume), [undefined, SESSION]);
});

test("a deadline too short for another round ends asked without lingering", async () => {
  const t = world();
  t.w.agent = async () => { edit(t); t.w.time = T0 + 300 * MIN; return ASK; };
  assert.equal(await t.run(), "asked");
  assert.equal(t.w.time, T0 + 300 * MIN);
  assert.deepEqual(t.w.summaries, [HEADLINE.reading, HEADLINE.decideLater(1)]);
  assert.deepEqual(posts(t).map((a) => a.type), ["elicitation"]);
  assert.equal(t.w.ticket.state, TODO);
});

test("the linger ends early enough for a full resume, the review and the PR", async () => {
  const t = world();
  // 330 minutes of budget less 60 for a resume, 30 for the review and 20 for the PR: the linger ends at minute 220.
  t.w.agent = async () => { t.w.time = T0 + 210 * MIN; return ASK; };
  assert.equal(await t.run(), "asked");
  assert.ok(t.w.summaries.includes(HEADLINE.decide(1, "13:40 UTC")));
  assert.equal(t.w.time, T0 + 220 * MIN);
});

test("Review Focus 2: a reply sent while the resumed session works is not taken, and its queued run handles it", async () => {
  const t = world();
  // leftStartedAfter as Linear answers it: the ticket left a started state after `since`.
  t.deps.linear.leftStartedAfter = async (_id, since) => t.w.moves.some((m) => m.from.type === "started" && m.at > Date.parse(since));
  t.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    edit(t);
    await t.advance(10 * MIN);
    return DONE;
  };
  t.w.onSleep = replyOnce(t, TAKE_ALL);
  assert.equal(await t.run(), "done");
  assert.equal(t.w.session.taken.length, 1);
  // Linear holds a reply typed while the turn is open and delivers it when the hand-off lands.
  const at = new Date(t.w.time + 1_000).toISOString();
  t.w.session.messages.push({ from: "person", body: "Also rename it.", at });
  t.w.time += 2_000;
  t.w.agent = async () => DONE;
  assert.equal(await shipTicket({ ...payload, requestedAt: at }, t.deps), "done");
  assert.ok(t.w.workInputs.at(-1)!.prompt.includes("REQUEST\nAlso rename it."));
  assert.equal(t.w.workInputs.at(-1)!.resume, undefined);
});

// leftStartedAfter as Linear answers it: the ticket left a started state after `since`.
const realLeft = (t: World) => {
  t.deps.linear.leftStartedAfter = async (_id, since) => t.w.moves.some((m) => m.from.type === "started" && m.at > Date.parse(since));
};
const say = (t: World, body: string, at = t.w.time) => {
  const m = { from: "person" as const, body, at: new Date(at).toISOString() };
  t.w.session.messages.push(m);
  return m.at;
};

test("a reply sent while the job builds is answered by its queued run", async () => {
  const t = world();
  realLeft(t);
  say(t, "@hopper build it", Date.parse(payload.requestedAt));
  let mid = "";
  t.w.agent = async () => {
    edit(t);
    await t.advance(10 * MIN);
    // The person presses Send mid-build; Linear queues a run with this request time.
    mid = say(t, "Also rename it.");
    await t.advance(10 * MIN);
    return DONE;
  };
  assert.equal(await t.run(), "done");
  assert.equal(t.w.ticket.state, IN_REVIEW);
  t.w.agent = async () => DONE;
  assert.equal(await shipTicket({ ...payload, requestedAt: mid }, t.deps), "done");
  assert.ok(t.w.workInputs.at(-1)!.prompt.includes("REQUEST\nAlso rename it."));
});

test("a request a run already read is still skipped by its queued run", async () => {
  const t = world();
  realLeft(t);
  // Two requests queue before the first run starts; the first run reads both.
  say(t, "@hopper build it", Date.parse(payload.requestedAt));
  const second = say(t, "@hopper build it", Date.parse(payload.requestedAt) + 1_000);
  t.w.agent = async () => { edit(t); return DONE; };
  assert.equal(await t.run(), "done");
  const before = t.calls.length;
  assert.equal(await shipTicket({ ...payload, requestedAt: second }, t.deps), "skipped");
  assert.equal(t.calls.length, before);
  assert.equal(t.w.logs.at(-1), "skipped: the reply was already answered");
});

test("two replies sent during one resume are both answered", async () => {
  const t = world();
  realLeft(t);
  const r: string[] = [];
  t.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    edit(t);
    await t.advance(MIN);
    r.push(say(t, "R2: and log it"));
    await t.advance(MIN);
    r.push(say(t, "R3: and test it"));
    await t.advance(MIN);
    return DONE;
  };
  t.w.onSleep = replyOnce(t, "R1: poll it");
  assert.equal(await t.run(), "done");
  t.w.agent = async () => DONE;
  // R2's run reads R3 too, so R3's run finds it taken.
  assert.equal(await shipTicket({ ...payload, requestedAt: r[0] }, t.deps), "done");
  const prompt = t.w.workInputs.at(-1)!.prompt;
  assert.ok(prompt.includes("R2: and log it") && prompt.includes("REQUEST\nR3: and test it"));
  assert.equal(await shipTicket({ ...payload, requestedAt: r[1] }, t.deps), "skipped");
});

test("a reply sent mid-build is taken with the answer to the question that follows", async () => {
  const t = world();
  realLeft(t);
  let mid = "";
  t.w.agent = async ({ resume }) => {
    if (resume !== undefined) return DONE;
    edit(t);
    await t.advance(MIN);
    mid = say(t, "Also rename it.");
    await t.advance(MIN);
    return ASK;
  };
  t.w.onSleep = () => { if (t.w.session.messages.length === 1) say(t, "1: yes"); };
  assert.equal(await t.run(), "done");
  const reply = t.w.workInputs[1].prompt;
  assert.ok(reply.includes("Also rename it.") && reply.includes("1: yes"));
  const before = t.calls.length;
  assert.equal(await shipTicket({ ...payload, requestedAt: mid }, t.deps), "skipped");
  assert.equal(t.calls.length, before);
});

test("a reply held during the turn and delivered with the question is not skipped by its queued run", async () => {
  const t = world();
  t.deps.lingerMs = 0;
  t.deps.linear.leftStartedAfter = async (_id, since) => t.w.moves.some((m) => m.from.type === "started" && m.at > Date.parse(since));
  // Each state change takes a moment, so the order of the move and the post shows in the times.
  const real = t.deps.linear.setState;
  t.deps.linear.setState = async (id, to) => { t.w.time += 1; return real(id, to); };
  t.w.agent = async () => { edit(t); return ASK; };
  assert.equal(await t.run(), "asked");
  // Linear delivers the held reply as soon as the elicitation lands.
  const at = new Date(t.activities.find((a) => a.type === "elicitation")!.at).toISOString();
  t.w.session.messages.push({ from: "person", body: "1: yes, and rename it.", at });
  t.w.agent = async () => DONE;
  assert.equal(await shipTicket({ ...payload, requestedAt: at }, t.deps), "done");
  assert.ok(t.w.workInputs.at(-1)!.prompt.includes("REQUEST\n1: yes, and rename it."));
});

test("a reply sent while the resumed session works is taken by the next linger at once", async () => {
  const t = world();
  const ask2: WorkResult = { ...ASK, lead: "One more call before I build.", decisions: [{ ...PICK, open: false }, { ...PICK, text: "Name the flag" }] };
  let resumes = 0;
  t.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    if (resumes++ > 0) return DONE;
    // R2 arrives while the session works on R1, then the session asks again.
    await t.advance(MIN);
    t.w.session.messages.push({ from: "person", body: "R2: call it --fast", at: new Date(t.w.time).toISOString() });
    await t.advance(MIN);
    return ask2;
  };
  t.w.onSleep = replyOnce(t, "R1: poll it");
  let sleeps = 0;
  const sleep = t.deps.sleep;
  t.deps.sleep = async (ms) => { sleeps++; return sleep(ms); };
  assert.equal(await t.run(), "done");
  // One sleep waits for R1; the second linger finds R2 on its first poll.
  assert.equal(sleeps, 1);
  assert.equal(t.w.workInputs.length, 3);
  assert.ok(t.w.workInputs[1].prompt.includes("R1: poll it"));
  assert.ok(t.w.workInputs[2].prompt.includes("R2: call it --fast"));
  assert.equal(t.w.workInputs[2].resume, SESSION);
  assert.equal(t.activities.filter((a) => a.type === "elicitation").length, 2);
  // Both replies are marked, so their queued runs skip.
  assert.equal(t.w.session.taken.length, 2);
  for (const m of t.w.session.messages) assert.equal(alreadyTaken(t.w.session, m.at), true, m.body);
});

test("a reply that fails to resume and in a fresh session: failed, partial work pushed, state restored", async () => {
  const t = world();
  t.w.agent = async ({ resume }) => {
    if (resume || t.w.workInputs.length > 1) throw new Error("secret agent text");
    return ASK;
  };
  t.w.onSleep = () => {
    if (!t.w.session.messages.length) t.w.session.messages.push({ from: "person", body: TAKE_ALL, at: new Date(t.w.time).toISOString() });
  };
  assert.equal(await t.run(), "failed");
  assert.equal(t.last().body, failure(FAILED.runError, RUN_URL, SAFE.partialPushed(BRANCH)));
  assert.equal(t.w.ticket.state, TODO);
  fixedLogs(t);
});

test("discuss: answer posted as one response, no state change, no push, no ledger", async () => {
  const t = world();
  t.w.session.messages = [{ from: "person", body: "What are the trade-offs?", at: payload.requestedAt }];
  t.w.agent = async () => ({ status: "answer", answer: "A is faster; B is simpler. I'd pick B.", decisions: [] });
  assert.equal(await t.run(), "answered");
  // The run marks the request read before it starts, so a duplicate of it skips.
  assert.deepEqual(t.calls, ["save:false", "thought", ...START.slice(1), "response", "save:true"]);
  assert.equal(t.activities[0].body, REQUEST_TAKEN);
  assert.equal(t.last().body, "A is faster; B is simpler. I'd pick B.");
  assert.ok(t.w.workInputs[0].prompt.includes("REQUEST\nWhat are the trade-offs?"));
  assert.equal(t.w.summaries.at(-1), HEADLINE.answered);
  assert.equal(t.w.ticket.state, TODO);
});

test("a mention's words reach REQUEST: the session's comment is the request", async () => {
  const t = world();
  // A mention starts the session as `created`: no prompt activity, only the comment.
  const at = new Date(Date.parse(payload.requestedAt) - 1_000).toISOString();
  const gql = (async () => ({
    viewer: { id: ME },
    agentSession: { dismissedAt: null, activities: { nodes: [] }, comment: { id: "c", body: "@Hopper triage this", createdAt: at, user: { id: "amy" } } },
  })) as unknown as Gql;
  t.deps.linear.getSession = (id) => getSession(gql, id);
  t.w.agent = async () => ({ status: "answer", answer: "Triaged.", decisions: [] });
  assert.equal(await t.run(), "answered");
  assert.ok(t.w.workInputs[0].prompt.includes("REQUEST\n@Hopper triage this"), t.w.workInputs[0].prompt);
});

test("discuss with settled decisions: the ledger keeps the earlier brief", async () => {
  const t = world();
  t.w.ticket.comments = [{ id: "L1", author: "factory", authorId: ME, authorUrl: null, body: renderLedger([], "Old brief."), createdAt: "2026-12-01T09:00:00.000Z" }];
  const settled: Decision = { by: "you", open: false, text: "Use B", why: "Simpler" };
  t.w.agent = async () => ({ status: "answer", answer: "B it is.", decisions: [settled] });
  assert.equal(await t.run(), "answered");
  assert.deepEqual(t.w.edits, [{ id: "L1", body: renderLedger([settled], "Old brief.") }]);
});

test("triage only in Triage: needs-info is an elicitation and the ticket stays in Triage", async () => {
  const t = world();
  t.w.ticket.state = TRIAGE;
  t.w.agent = async () => verdict("needs-info");
  assert.equal(await t.run(), "triaged");
  assert.deepEqual(t.calls, [...START, "comment", "elicitation", "save:true"]);
  assert.equal(t.last().body, "Message for needs-info.");
  assert.equal(t.w.ticket.state, TRIAGE);
  assert.equal(t.w.ticket.delegateId, ME);
  assert.ok(t.w.workInputs[0].prompt.includes("TICKET STATE\nTriage"));
  assert.equal(t.w.summaries.at(-1), HEADLINE.triaged("verdict given"));
  assert.deepEqual(t.w.comments, [renderLedger([], "Triage brief.")]);
  fixedLogs(t);
});

test("triage only in Triage: ready moves the ticket to the triaged state and builds nothing", async () => {
  const t = world();
  t.w.ticket.state = TRIAGE;
  t.w.agent = async () => verdict("ready");
  assert.equal(await t.run(), "triaged");
  assert.deepEqual(t.calls, [...START, "comment", "state:backlog", "response", "save:true"]);
  assert.equal(t.w.ticket.state, BACKLOG);
  assert.equal(t.w.ticket.delegateId, ME);
  for (const c of ["review", "write-pr", "create"]) assert.ok(!t.calls.includes(c), c);
  assert.ok(!t.calls.some((c) => c.startsWith("push:")));
});

test("wontfix removes the delegate", async () => {
  const t = world();
  t.w.ticket.state = TRIAGE;
  t.w.agent = async () => verdict("wontfix", { why: "rejected" });
  assert.equal(await t.run(), "triaged");
  assert.deepEqual(t.calls, [...START, "comment", "state:backlog", "clearDelegate", "response", "save:true"]);
  assert.equal(t.w.ticket.delegateId, null);
  assert.equal(t.last().body, "Message for wontfix.");
});

test("a verdict outside Triage leaves the state; human removes the delegate", async () => {
  const t = world();
  t.w.agent = async () => verdict("human");
  assert.equal(await t.run(), "triaged");
  assert.deepEqual(t.calls, [...START, "comment", "clearDelegate", "response", "save:true"]);
  assert.equal(t.w.ticket.state, TODO);
});

test("reply after the linger restarts from the ledger", async () => {
  const t = world();
  const ledger = renderLedger([PICK], "Asked before.");
  t.w.ticket.comments = [{ id: "L1", author: "factory", authorId: ME, authorUrl: null, body: ledger, createdAt: "2026-12-01T09:30:00.000Z" }];
  t.w.session.messages = [
    { from: "agent", body: decideBody(ASK.lead, [PICK]), at: "2026-12-01T09:31:00.000Z" },
    { from: "person", body: TAKE_ALL, at: payload.requestedAt },
  ];
  assert.equal(await t.run(), "done");
  const prompt = t.w.workInputs[0].prompt;
  assert.ok(prompt.includes(`LEDGER\n${ledger}`), prompt);
  assert.ok(prompt.includes(`REQUEST\n${TAKE_ALL}`), prompt);
  assert.equal(t.w.workInputs[0].resume, undefined);
  // The ledger is edited in place, never posted again.
  assert.deepEqual(t.w.comments, []);
  assert.deepEqual(t.w.edits.map((e) => e.id), ["L1"]);
});

test("an in-flight ticket's old brief stands in for the ledger", async () => {
  const t = world();
  t.w.ticket.comments = [{ id: "c0", author: "factory", authorId: ME, authorUrl: null, body: `${TRIAGE_HEADER}\n\n## Agent Brief\nCarry this.`, createdAt: "2026-12-01T09:00:00.000Z" }];
  assert.equal(await t.run(), "done");
  assert.ok(t.w.workInputs[0].prompt.includes("## Agent Brief\nCarry this."));
  // The old brief is not a ledger: the first one is posted.
  assert.equal(t.w.comments.length, 1);
});

test("the first file edit moves the ticket to In Progress once", async () => {
  const t = world();
  t.w.agent = async () => {
    t.deps.progress.live(assistant(use("Read", { file_path: "src/a.ts" })));
    await t.advance(MIN);
    assert.equal(t.w.ticket.state, TODO);
    edit(t);
    t.deps.progress.live(assistant(use("Write", { file_path: "src/b.ts" })));
    edit(t);
    // A watch poll while the ticket is In Progress is no stop.
    await t.advance(2 * MIN);
    return DONE;
  };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...START, "state:prog", "review", "write-pr", `push:${BRANCH}`, "create", "link", "comment", "state:rev", "response", "save:true"]);
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("a failed move to In Progress is logged and the run goes on", async () => {
  const t = world();
  const real = t.deps.linear.setState;
  t.deps.linear.setState = async (id, to) => { if (to === IN_PROGRESS.id) throw new Error("secret"); return real(id, to); };
  t.w.agent = async () => { edit(t); return DONE; };
  assert.equal(await t.run(), "done");
  assert.ok(t.logs.includes("moving to In Progress"));
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("a person moved the ticket to In Progress by hand: no stop", async () => {
  const t = world();
  t.w.agent = async () => { t.w.ticket.state = IN_PROGRESS; await t.advance(2 * MIN); return DONE; };
  assert.equal(await t.run(), "done");
});

test("a review fix round resumes the working session", async () => {
  const t = world();
  const finding: Finding = { blocking: true, axis: "brief", where: "src/a.ts", text: "Missing 404." };
  let reviews = 0;
  t.w.review = async () => (reviews++ === 0 ? { findings: [finding] } : { findings: [] });
  const fixed: WorkResult = { ...DONE, headline: "fixed it", summary: "Summary, fixed." };
  t.w.agent = async ({ resume }) => { if (resume === undefined) return DONE; t.w.head = "c".repeat(40); return fixed; };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...START, "review", "resume", "review", "write-pr", ...DELIVERED]);
  assert.deepEqual(t.w.workInputs[1], { branch: BRANCH, prompt: buildFixPrompt([finding]), resume: SESSION });
  assert.deepEqual(t.w.plans.at(-1), [{ content: reviewStep({ ...APPROVED, rounds: 2 }), status: "completed" }]);
  // The fix round's result is the one handed off.
  assert.equal(t.last().body, handOff("Summary, fixed.", { open: 0, prUrl: PR_URL, ciNote: "" }));
  assert.equal(t.w.summaries.at(-1), HEADLINE.prReady("fixed it"));
  fixedLogs(t);
});

test("a fix round with no session id to resume: the finding stays open", async () => {
  const t = world();
  t.w.sessionOut = null;
  t.w.review = async () => ({ findings: [{ blocking: true, axis: "brief", where: "src/a.ts", text: "Missing 404." }] });
  assert.equal(await t.run(), "done");
  assert.ok(!t.calls.includes("resume"));
  assert.ok(t.logs.includes("the fix round"));
  assert.equal(t.last().body, handOff("Summary.", { open: 1, prUrl: PR_URL, ciNote: "" }));
});

test("writing the ledger fails: logged, the run still hands off", async () => {
  const t = world();
  t.w.fail.add("comment");
  assert.equal(await t.run(), "done");
  assert.ok(t.logs.includes("writing the ledger"));
  assert.equal(t.last().body, HANDED_OFF);
});

// --- done ---

test("done: review, PR writer, push, PR, ledger, In Review, hand-off with the PR URL", async () => {
  const t = world();
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, ...DELIVERED]);
  assert.equal(t.last().body, HANDED_OFF);
  const [{ title, body }] = t.w.prArgs;
  assert.equal(title, "Title");
  assert.ok(body.startsWith("Why."), body);
  assert.ok(body.includes("Passed on the first round."), body);
  assert.ok(body.includes("Closes ABC-1"), body);
  // The writer sees the reviewed range and the work's brief.
  assert.equal(t.w.prInput?.branch, BRANCH);
  for (const part of [BASE_SHA, HEAD_SHA, "Brief.", "Summary."]) assert.ok(t.w.prInput!.prompt.includes(part), part);
  assert.deepEqual(t.saved[0], {
    issueId: payload.issueId, sessionId: payload.sessionId,
    todoStateId: "todo", inProgressStateId: "prog", reported: false,
  });
  assert.equal(t.timers.size, 0);
  assert.equal(t.w.workInputs[0].branch, BRANCH);
  assert.match(t.w.workInputs[0].prompt, /^Work on the ticket below[^]*Please `!id` \$\(id\)/);
  assert.ok(t.w.workInputs[0].prompt.includes("REQUEST\nNo request in words."));
  assert.deepEqual(t.w.comments, [renderLedger([], "Brief.")]);
  assert.deepEqual(t.w.links, [`${LINK.run} ${RUN_URL}`, `${LINK.pr} ${PR_URL}`]);
  fixedLogs(t);
});

test("done: each check is a permanent Ran row with its result, posted before the hand-off", async () => {
  const t = world();
  t.w.agent = async () => ({ ...DONE, checks: [{ command: "npm test", result: "41 passed" }, { command: "npm run typecheck", result: "clean" }] });
  let rowsAtHandOff = -1;
  const post = t.deps.linear.postActivity;
  t.deps.linear.postActivity = async (s, a) => {
    if (a.type === "response") rowsAtHandOff = t.w.actions.filter((x) => !x.ephemeral).length;
    return post(s, a);
  };
  assert.equal(await t.run(), "done");
  assert.equal(rowsAtHandOff, 2);
  const rows = t.w.actions.filter((a) => !a.ephemeral);
  assert.deepEqual(rows.map(({ at: _, ...a }) => a), [
    { action: RAN, parameter: "npm test", result: "41 passed" },
    { action: RAN, parameter: "npm run typecheck", result: "clean" },
  ]);
  assert.equal(t.last().body, HANDED_OFF);
});

test("done with no In Review state: no state change", async () => {
  const t = world();
  t.w.ticket.teamStates = [TODO, IN_PROGRESS, DONE_STATE];
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "create", "link", "comment", "response", "save:true"]);
});

test("done with an open PR: update, not create", async () => {
  const t = world();
  t.w.pr = { number: 5, state: "OPEN" };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "update:5", "link", "comment", "state:rev", "response", "save:true"]);
  assert.equal(t.w.prArgs[0].title, "Title");
  assert.ok(t.w.prArgs[0].body.startsWith("Why."));
});

test("continued branch without a PR, no new commits, ahead of the default branch: PR, no push", async () => {
  const t = world();
  Object.assign(t.w, { exists: true, newCommits: 0, ahead: 2 });
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, "create", "link", "comment", "state:rev", "response", "save:true"]);
});

test("review still blocking at the cap: PR opens, In Review, the hand-off says findings are open, the PR lists them", async () => {
  const t = world();
  const finding: Finding = { blocking: true, axis: "brief", where: "src/a.ts", text: "SECRET finding text" };
  t.w.review = async () => ({ findings: [finding] });
  let round = 0;
  // Each fix round moves the branch, so the loop reviews again until the cap.
  t.w.agent = async () => { t.w.head = String(round++).repeat(40); return DONE; };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...START, "review", "resume", "review", "resume", "review", "write-pr", ...DELIVERED]);
  assert.equal(t.last().body, handOff("Summary.", { open: 1, prUrl: PR_URL, ciNote: "" }));
  assert.ok(t.last().body.includes(reviewOpenNote(1)));
  assert.ok(t.w.prArgs[0].body.includes(REVIEW_SAID.open(3)));
  assert.ok(t.w.prArgs[0].body.includes("`src/a.ts`: SECRET finding text"));
  assert.equal(t.w.plans.at(-1)!.at(-1)!.content, reviewStep({ status: "open", rounds: 3, open: [finding], notes: [] }));
  for (const l of t.logs) assert.ok(!l.includes("SECRET"), l);
});

test("the PR writer fails: still done, fallback body with Evidence and Review", async () => {
  const t = world();
  t.w.agent = async () => ({ ...DONE, checks: [{ command: "npm test", result: "passed" }] });
  t.w.fail.add("write-pr");
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, ...DELIVERED]);
  const [{ title, body }] = t.w.prArgs;
  assert.equal(title, "Add it");
  assert.ok(body.startsWith("Summary."), body);
  assert.ok(body.includes("## Evidence\n\n- `npm test`: passed"), body);
  assert.ok(body.includes("## Review\n\nPassed on the first round."), body);
  assert.ok(body.endsWith("Closes ABC-1"), body);
  assert.ok(t.logs.includes("the PR writer"));
});

test("the PR writer gets only the time left before the deadline", async () => {
  const t = world();
  // The review ends 320 minutes into the run's 330-minute budget, so the writer gets 10, not its own 15.
  t.w.review = async () => { t.w.time = T0 + 320 * MIN; return { findings: [] }; };
  t.deps.runPr = async ({ signal }) => {
    t.w.agentSignal = signal;
    t.w.calls.push("write-pr");
    await t.advance(9 * MIN);
    assert.equal(signal.aborted, false);
    return t.w.untilAborted(MIN);
  };
  assert.equal(await t.run(), "done");
  assert.ok(t.calls.includes("write-pr"));
  assert.equal(t.w.prArgs[0].title, "Add it");
  // Past the deadline the writer does not run at all.
  const late = world();
  late.w.review = async () => { late.w.time = T0 + 330 * MIN; return { findings: [] }; };
  assert.equal(await late.run(), "done");
  assert.deepEqual(late.calls, [...START, "review", ...DELIVERED]);
});

test("no time left for the review: the PR still opens and says why, under a fixed log step", async () => {
  const t = world();
  t.w.agent = async () => { t.w.time = T0 + 290 * MIN; return DONE; }; // the work leaves 40 of the 330 minutes
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...START, "write-pr", ...DELIVERED]);
  assert.ok(t.w.prArgs[0].body.includes(`## Review\n\n${REVIEW_SAID.notRunOutOfTime}`), t.w.prArgs[0].body);
  assert.equal(t.last().body, HANDED_OFF);
  assert.ok(t.logs.includes("no time for the review"));
  fixedLogs(t);
});

test("no review base, a head that cannot be read, or one that is not a SHA: no PR writer, fallback body, still done", async () => {
  const noBase = world();
  noBase.deps.git.mergeBase = async () => { throw new Error("secret"); };
  // Only the PR section's read of the head goes wrong: the loop's reads before it stay good.
  const inPrSection = (t: World, head: () => Promise<string>) => {
    let inPr = false;
    const log = t.deps.log;
    t.deps.log = (step, err) => { if (step === "::group::Pull request") inPr = true; log(step, err); };
    t.deps.git.head = async () => (inPr ? head() : HEAD_SHA);
    return t;
  };
  const noHead = inPrSection(world(), async () => { throw new Error("secret"); });
  const badHead = inPrSection(world(), async () => "$(id)");
  for (const t of [noBase, noHead, badHead]) {
    assert.equal(await t.run(), "done");
    assert.ok(!t.calls.includes("write-pr"));
    assert.equal(t.calls.includes("review"), t !== noBase);
    assert.equal(t.logs.includes("the PR writer"), t !== noBase);
    assert.equal(t.w.prArgs[0].title, "Add it");
    assert.ok(t.w.prArgs[0].body.includes("## Evidence"));
    for (const l of t.logs) assert.ok(!l.includes("secret") && !l.includes("$(id)"), l);
  }
  assert.ok(noBase.w.prArgs[0].body.includes(REVIEW_SAID.notRun));
});

test("a stop during the PR writer: stopped, no PR, ledger written, delegate removed", async () => {
  const t = world();
  t.deps.runPr = async ({ signal }) => {
    t.w.agentSignal = signal;
    t.w.calls.push("write-pr");
    t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z";
    return t.w.untilAborted(MIN);
  };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "comment", "clearDelegate", "response", "save:true"]);
  assert.equal(t.last().body, STOPPED);
  assert.equal(t.w.summaries.at(-1), HEADLINE.stopped);
});

test("a stop the check after the PR writer finds: stopped, no PR", async () => {
  const t = world();
  t.w.runPrHook = () => { t.w.ticket.delegateId = "someone-else"; };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "comment", "response", "save:true"]);
});

test("the check after the PR writer cannot be made: failed, no PR", async () => {
  const t = world();
  // Only the check right after the writer fails; the closing's own reads still work.
  t.w.runPrHook = () => {
    const real = t.deps.linear.getTicket;
    t.deps.linear.getTicket = async () => { t.deps.linear.getTicket = real; throw new Error("secret"); };
  };
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "comment", "error", "save:true"]);
  assert.ok(t.logs.includes("checking Linear"));
});

test("a stop during review: stopped, no PR writer, no PR", async () => {
  const t = world();
  t.w.review = async () => { t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return t.w.untilAborted(MIN); };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, [...START, "review", `push:${BRANCH}`, "comment", "clearDelegate", "response", "save:true"]);
  assert.equal(t.last().body, STOPPED);
});

// --- not done ---

test("continued branch without a PR, nothing ahead of the default branch: no push, no PR, failed", async () => {
  const t = world();
  Object.assign(t.w, { exists: true, newCommits: 0, ahead: 0 });
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, "comment", "error", "save:true"]);
});

test("open PR, no new commits: failed even though the branch is ahead", async () => {
  const t = world();
  t.w.pr = { number: 5, state: "OPEN" };
  Object.assign(t.w, { newCommits: 0, ahead: 2 });
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, "comment", "error", "save:true"]);
});

test("comparing a continued branch with the default branch fails: pushed, no PR, failed", async () => {
  const t = world();
  t.w.exists = true;
  t.deps.git.countCommits = async (start) => { if (start === null) throw new Error("x"); return 1; };
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, "error", "save:true"]);
  assert.equal(t.last().body, failure(FAILED.runError, RUN_URL, SAFE.partialPushed(BRANCH)));
});

test("agent rejects: push, no PR, error with the run URL and no text from the error", async () => {
  const t = world();
  t.w.agent = async () => { throw new Error("secret agent text"); };
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, "error", "save:true"]);
  assert.match(t.last().body, /actions\/runs\/1/);
  assert.doesNotMatch(t.last().body, /secret/);
  assert.equal(t.last().body, failure(FAILED.runError, RUN_URL, SAFE.partialPushed(BRANCH)));
  assert.equal(t.w.summaries.at(-1), HEADLINE.failed);
});

test("agent rejects after its first edit: back to the state it started in", async () => {
  const t = world();
  t.w.agent = async () => { edit(t); throw new Error("secret agent text"); };
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, "state:prog", `push:${BRANCH}`, "state:todo", "error", "save:true"]);
  assert.equal(t.w.ticket.state, TODO);
});

test("agent rejects and the push fails: still reported", async () => {
  const t = world();
  t.w.agent = async () => { throw new Error("secret agent text"); };
  t.w.fail.add("push");
  assert.equal(await t.run(), "failed");
  assert.ok(t.last().body.includes(FAILED.partialPushFailed));
  assert.doesNotMatch(t.last().body, /secret/);
});

test("no new commits: no push, error", async () => {
  const t = world();
  t.w.newCommits = 0;
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, "comment", "error", "save:true"]);
  // The reason already says there is nothing to deliver.
  assert.equal(t.last().body, failure(FAILED.noCommits, RUN_URL));
});

test("preparing the branch fails: no agent, no push, error", async () => {
  const t = world();
  t.w.fail.add("prepare");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START.slice(0, -1), "error", "save:true"]);
  assert.equal(t.last().body, failure(FAILED.runError, RUN_URL, SAFE.nothingPushed));
});

test("push throws on done: error, failed", async () => {
  const t = world();
  t.w.fail.add("push");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "comment", "error", "save:true"]);
  assert.equal(t.last().body, failure(FAILED.pushFailed, RUN_URL));
  assert.doesNotMatch(t.last().body, /secret/);
});

test("push refused for a workflow change: error says why and carries the patch, fenced", async () => {
  const t = world();
  t.w.fail.add("push");
  const patch = "--- a/.github/workflows/ci.yml\n+  run: echo ```x```";
  t.w.workflowPatch = patch;
  assert.equal(await t.run(), "failed");
  const fence = "````";
  assert.equal(t.last().body, failure(FAILED.pushFailed, RUN_URL, `${WORKFLOW_NOTE}\n\n${fence}diff\n${patch}\n${fence}`));
});

test("push refused for a workflow change too large to show: says so, no patch", async () => {
  const t = world();
  t.w.fail.add("push");
  t.w.workflowPatch = "x".repeat(30_001);
  assert.equal(await t.run(), "failed");
  assert.ok(t.last().body.includes(WORKFLOW_NOTE_TOO_LARGE));
  assert.doesNotMatch(t.last().body, /xxx/);
});

test("opening the PR throws: error, failed", async () => {
  const t = world();
  t.w.fail.add("create");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "create", "comment", "error", "save:true"]);
  assert.doesNotMatch(t.last().body, /secret/);
  assert.ok(t.last().body.includes(PR_SETTING));
  assert.equal(t.last().body, failure(`${FAILED.prFailed} ${PR_SETTING}`, RUN_URL));
});

test("updating the PR throws: the error does not mention the setting for creating one", async () => {
  const t = world();
  t.w.pr = { number: 5, state: "OPEN" };
  t.w.fail.add("update");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...REVIEWED, `push:${BRANCH}`, "update:5", "comment", "error", "save:true"]);
  assert.ok(!t.last().body.includes(PR_SETTING));
});

// --- stopping and watching ---

for (const [name, cleared, change] of [
  ["stop request", ["clearDelegate"], (w: World["w"]) => { w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; }],
  ["dismissal", ["clearDelegate"], (w: World["w"]) => { w.session.dismissedAt = "2026-12-01T10:00:30.000Z"; }],
  ["removed delegate", [], (w: World["w"]) => { w.ticket.delegateId = null; }],
  ["another delegate", [], (w: World["w"]) => { w.ticket.delegateId = "other"; }],
] as const) {
  test(`stopped by ${name}: aborted, push, no PR, ${cleared.length ? "delegate removed" : "delegate kept as it is"}, message`, async () => {
    const t = world();
    t.w.agent = async () => { change(t.w); return t.w.untilAborted(MIN); };
    assert.equal(await t.run(), "stopped");
    assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, ...cleared, "response", "save:true"]);
    assert.equal(t.last().body, STOPPED);
  });

  test(`${name} just as the agent finishes: no PR`, async () => {
    const t = world();
    t.w.agent = async () => { change(t.w); return DONE; };
    assert.equal(await t.run(), "stopped");
    assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, ...cleared, "response", "save:true"]);
  });
}

test("stopped, then delegated to someone else before the end: delegate kept", async () => {
  const t = world();
  t.w.agent = async () => { t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return t.w.untilAborted(MIN); };
  t.deps.git.push = async () => { t.w.ticket.delegateId = "other"; };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, [...START, "response", "save:true"]);
  assert.equal(t.w.ticket.delegateId, "other");
});

test("stopped, removing the delegate fails: no closing message, failed, reported: false", async () => {
  const t = world();
  t.w.agent = async () => { t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return t.w.untilAborted(MIN); };
  t.w.fail.add("clearDelegate");
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, "clearDelegate"]);
  assert.deepEqual(t.saved.map((s) => s.reported), [false]);
});

test("stopped with a failing push: still says stopped", async () => {
  const t = world();
  t.w.agent = async () => { t.w.session.dismissedAt = "2026-12-01T10:00:30.000Z"; return t.w.untilAborted(MIN); };
  t.w.fail.add("push");
  assert.equal(await t.run(), "stopped");
  assert.equal(t.last().body, closing({ kind: "stopped" }, { note: FAILED.partialPushFailed, runUrl: RUN_URL }).body);
});

test("a person moved the ticket to Done mid-run: aborted, state not changed, delegate removed", async () => {
  const t = world();
  t.w.agent = async () => { t.w.ticket.state = DONE_STATE; return t.w.untilAborted(MIN); };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, "clearDelegate", "response", "save:true"]);
  assert.equal(t.w.ticket.state, DONE_STATE);
});

test("a stop the watch saw counts even if it is undone before the final check", async () => {
  const t = world();
  t.w.agent = async () => {
    t.w.ticket.delegateId = null;
    await t.advance(MIN);
    t.w.ticket.delegateId = ME;
    throw new Error("aborted");
  };
  assert.equal(await t.run(), "stopped");
});

test("a stop from a poll still in flight at the end counts, even if the final check says no", async () => {
  const t = world();
  const real = t.deps.linear.getTicket;
  let releasePoll = () => {};
  t.w.agent = async () => {
    t.deps.linear.getTicket = async (id) => {
      const seen = { ...(await real(id)), delegateId: null };
      await new Promise<void>((r) => { releasePoll = r; });
      return seen;
    };
    await t.advance(MIN);
    t.deps.linear.getTicket = async (id) => {
      releasePoll();
      await new Promise((r) => setImmediate(r));
      t.deps.linear.getTicket = real;
      return real(id);
    };
    return DONE;
  };
  assert.equal(await t.run(), "stopped");
  // The poll lands during the check after the work, so no review runs.
  assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, "clearDelegate", "response", "save:true"]);
});

test("a person moved the ticket while the PR was opening: not moved to In Review", async () => {
  const t = world();
  t.deps.pr.create = async () => { t.w.ticket.state = DONE_STATE; return PR_URL; };
  assert.equal(await t.run(), "done");
  assert.equal(t.w.ticket.state, DONE_STATE);
});

test("120 minutes pass: aborted, failed", async () => {
  const t = world();
  t.w.agent = async () => {
    await t.advance(119 * MIN);
    assert.equal(t.w.agentSignal?.aborted, false);
    return t.w.untilAborted(MIN);
  };
  assert.equal(await t.run(), "failed");
  assert.equal(t.last().type, "error");
  assert.deepEqual(t.calls.slice(-3), [`push:${BRANCH}`, "error", "save:true"]);
});

test("the timeout does not depend on Linear answering", async () => {
  const t = world();
  t.w.agent = async () => {
    t.w.fail.add("getTicket");
    try { return await t.w.untilAborted(120 * MIN); } finally { t.w.fail.clear(); }
  };
  assert.equal(await t.run(), "failed");
});

test("a result that arrives after the timeout still fails", async () => {
  const t = world();
  t.w.agent = async () => { await t.advance(121 * MIN); return DONE; };
  assert.equal(await t.run(), "failed");
  assert.equal(t.calls.includes("create"), false);
});

test("a silent 60-minute station gets an ephemeral check-in every 20 minutes, so the session never goes stale", async () => {
  const t = world();
  t.w.agent = async () => { await t.advance(60 * MIN); return DONE; };
  assert.equal(await t.run(), "done");
  const checkIns = t.activities.filter((a) => a.type === "thought");
  assert.deepEqual(checkIns.map((a) => [a.at - T0, a.body, a.ephemeral]),
    [[20 * MIN, stillWorking(20), true], [40 * MIN, stillWorking(40), true], [60 * MIN, stillWorking(60), true]]);
});

test("a live line counts as a post: an agent at work gets no check-in", async () => {
  const t = world();
  t.w.agent = async () => {
    for (let m = 0; m < 45; m++) {
      t.deps.progress.live(assistant(use("Read", { file_path: `src/${m}.ts` })));
      await t.advance(MIN);
    }
    return DONE;
  };
  assert.equal(await t.run(), "done");
  assert.equal(t.activities.filter((a) => a.ephemeral).length, 0);
  assert.ok(t.w.actions.length >= 40);
  assert.ok(t.w.actions.every((a) => a.ephemeral === true && a.action === LIVE.read));
});

test("a failing progress thought does not stop the run", async () => {
  const t = world();
  t.w.agent = async () => { t.w.fail.add("thought"); await t.advance(30 * MIN); return DONE; };
  assert.equal(await t.run(), "done");
});

test("one failed watch poll does not stop the run", async () => {
  const t = world();
  t.w.agent = async () => {
    t.w.fail.add("getTicket");
    await t.advance(MIN);
    t.w.fail.clear();
    await t.advance(MIN);
    return DONE;
  };
  assert.equal(await t.run(), "done");
});

test("the final check cannot be made: no PR, failed", async () => {
  const t = world();
  t.deps.git.countCommits = async () => { t.w.fail.delete("getTicket"); return 1; };
  t.w.agent = async () => { t.w.fail.add("getTicket"); return DONE; };
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, `push:${BRANCH}`, "error", "save:true"]);
});

// --- reporting ---

for (const fail of ["response", "setState"]) {
  test(`final report throws (${fail}): failed, state file still has reported: false`, async () => {
    const t = world();
    t.w.agent = async () => { t.w.fail.add(fail); return DONE; };
    assert.equal(await t.run(), "failed");
    assert.deepEqual(t.saved.map((s) => s.reported), [false]);
  });
}

test("payload: UUIDs and an ISO date", () => {
  assert.equal(payloadSchema.safeParse(payload).success, true);
  for (const bad of [{ issueId: "../x" }, { sessionId: "1" }, { requestedAt: "yesterday" }])
    assert.equal(payloadSchema.safeParse({ ...payload, ...bad }).success, false);
});

// --- App token ---

test("App: done mints once after the work and uses the token for push and PR", async () => {
  const t = world(); withApp(t);
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, "mint", ...DELIVERED]);
  assert.deepEqual(t.w.tokens, ["ghs_app", "ghs_app"]);
  assert.equal(t.last().body, HANDED_OFF);
});

test("App: an open PR is updated with the App token", async () => {
  const t = world(); withApp(t); t.w.pr = { number: 5, state: "OPEN" };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.w.tokens, ["ghs_app", "ghs_app"]);
});

test("App: no new commits on a continued branch: no push, PR with the App token", async () => {
  const t = world(); withApp(t); Object.assign(t.w, { exists: true, newCommits: 0, ahead: 2 });
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...REVIEWED, "mint", "create", "link", "comment", "state:rev", "response", "save:true"]);
  assert.deepEqual(t.w.tokens, ["ghs_app"]);
});

test("App: asked, stopped and failed runs never mint and push with the default token", async () => {
  for (const setup of [
    (t: World) => { t.deps.lingerMs = 0; t.w.agent = async () => ASK; },
    (t: World) => { t.w.agent = async () => { throw new Error("boom"); }; },
    // Stopped just as the agent finishes done: the outcome is stopped, so no App token.
    (t: World) => { t.w.agent = async () => { t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return DONE; }; },
  ]) {
    const t = world(); withApp(t); setup(t);
    await t.run();
    assert.ok(!t.calls.includes("mint"));
    assert.deepEqual(t.w.tokens, [undefined]);
  }
});

test("App: the token cannot be made: default token, PR opened, note in the hand-off", async () => {
  const t = world(); withApp(t, true);
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.w.tokens, [undefined, undefined]);
  assert.ok(t.w.logs.includes("making the App token"));
  assert.equal(t.last().body, handOff("Summary.", { open: 0, prUrl: PR_URL, ciNote: CI_NOTE }));
  assert.doesNotMatch(t.last().body, /secret detail/);
});

test("App: opening the PR with the App token fails: no hint about the Actions setting", async () => {
  const t = world(); withApp(t); t.w.fail.add("create");
  assert.equal(await t.run(), "failed");
  assert.ok(!t.last().body.includes(PR_SETTING));
});

test("App: the token cannot be made and opening the PR fails: the Actions setting hint stays", async () => {
  const t = world(); withApp(t, true); t.w.fail.add("create");
  assert.equal(await t.run(), "failed");
  assert.ok(t.last().body.includes(PR_SETTING));
});

test("no App: push and PR get no token", async () => {
  const t = world();
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.w.tokens, [undefined, undefined]);
});

// --- a follow-up on a ticket In Review ---

// A finished run left the ticket In Review with an open PR; a person asks for more.
const followUp = () => {
  const t = world();
  t.w.ticket.state = IN_REVIEW;
  t.w.pr = { number: 5, state: "OPEN" };
  return t;
};

test("follow-up from In Review, done: updates the open PR and ends In Review", async () => {
  const t = followUp();
  t.w.agent = async () => { edit(t); return DONE; };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.calls, [...START, "state:prog", "review", "write-pr", `push:${BRANCH}`, "update:5", "link", "comment", "state:rev", "response", "save:true"]);
  assert.equal(t.saved[0].todoStateId, "rev");
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("follow-up from In Review, failed: back to In Review", async () => {
  const t = followUp();
  t.w.agent = async () => { edit(t); throw new Error("x"); };
  assert.equal(await t.run(), "failed");
  assert.deepEqual(t.calls, [...START, "state:prog", `push:${BRANCH}`, "state:rev", "error", "save:true"]);
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("follow-up from In Review, stopped: back to In Review", async () => {
  const t = followUp();
  t.w.agent = async () => { edit(t); t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return t.w.untilAborted(MIN); };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.calls, [...START, "state:prog", `push:${BRANCH}`, "state:rev", "clearDelegate", "response", "save:true"]);
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("follow-up from In Review, discussed: stays In Review", async () => {
  const t = followUp();
  t.w.agent = async () => ({ status: "answer", answer: "It's fine.", decisions: [] });
  assert.equal(await t.run(), "answered");
  assert.equal(t.w.ticket.state, IN_REVIEW);
});

test("In Progress at start: skipped, a run may hold it", async () => {
  const t = followUp();
  t.w.ticket.state = IN_PROGRESS;
  assert.equal(await t.run(), "skipped");
  assert.deepEqual(t.calls, []);
});

// --- one sandbox per job ---

// The stations bound to a real session over a fake sandbox, run as main.ts runs a job.
// The sandbox plays the agent: each station answers through the world's own fake, as <result> tags.
// Stations share a model, so they are told apart by their prompts.
function inSandbox(t: World) {
  const sb = { creates: [] as string[], runs: [] as string[], checkouts: [] as string[], closes: 0 };
  const answer = (r: unknown) => ({ stdout: `Working.\n<result>${JSON.stringify(r)}</result>`, sessionId: SESSION });
  const box: Box = {
    run: async ({ prompt, signal }) => {
      t.w.agentSignal = signal;
      const station = prompt.startsWith("Review the change") ? "review" : prompt.startsWith("Write the pull request") ? "pr"
        : prompt.startsWith("Work on the ticket") ? "work" : "unknown";
      sb.runs.push(station);
      t.w.calls.push(station === "pr" ? "write-pr" : station);
      return answer(station === "review" ? await t.w.review() : station === "pr" ? t.w.prText : await t.w.agent({ prompt }));
    },
    resume: async ({ prompt, sessionId, signal }) => {
      t.w.agentSignal = signal;
      assert.equal(sessionId, SESSION);
      sb.runs.push("resume");
      t.w.calls.push("resume");
      return answer(await t.w.agent({ prompt, resume: sessionId }));
    },
    exec: async (c) => {
      const to = /checkout -q '(.*)' --/.exec(c)?.[1];
      if (to) sb.checkouts.push(to);
      return { stdout: c.includes("rev-parse") ? `${sb.checkouts.at(-1)}\n` : "", stderr: "", exitCode: 0 };
    },
    close: async () => { sb.closes++; return {}; },
  };
  // As main.ts wires it: an unusable result's evidence goes to the session as a thought.
  const diagnostics = createDiagnostics({
    postThought: (body) => t.deps.linear.postActivity(payload.sessionId, { type: "thought", body }), redact, log: (s, e) => t.deps.log(s, e),
  });
  const session = createJobSandbox({
    open: async (branch) => { sb.creates.push(branch); return box; },
    now: t.deps.now, log: (s, e) => t.deps.log(s, e), evidence: diagnostics.evidence,
  });
  Object.assign(t.deps, stationsIn(session));
  return { sb, run: () => withSandbox(session, () => t.run()) };
}
const timings = (t: World) => t.logs.filter((l) => / took \d+\.\ds$/.test(l));

test("sandbox: the work, review and the PR writer install once and share the sandbox, closed once", async () => {
  const t = world();
  const s = inSandbox(t);
  assert.equal(await s.run(), "done");
  assert.deepEqual(s.sb, { creates: [BRANCH], runs: ["work", "review", "pr"], checkouts: [BRANCH, BRANCH], closes: 1 });
  assert.equal(t.w.prArgs[0].title, "Title");
  assert.deepEqual(timings(t), ["creating the sandbox took 0.0s", "work took 0.0s", "switching stations took 0.0s",
    "review took 0.0s", "switching stations took 0.0s", "pr took 0.0s", "closing the sandbox took 0.0s"]);
  for (const l of t.logs) assert.ok(!l.includes("abc-1") && !l.includes("Add it") && !l.includes("Working"), l);
});

test("sandbox: a reply and a fix round resume the same session in the same sandbox", async () => {
  const t = world();
  let reviews = 0;
  t.w.review = async () => (reviews++ === 0 ? { findings: [{ blocking: true, axis: "brief", where: "src/a.ts", text: "Fix." }] } : { findings: [] });
  let resumes = 0;
  t.w.agent = async ({ resume }) => {
    if (resume === undefined) return ASK;
    if (resumes++ > 0) t.w.head = "c".repeat(40);
    return DONE;
  };
  t.w.onSleep = () => {
    if (!t.w.session.messages.length) t.w.session.messages.push({ from: "person", body: TAKE_ALL, at: new Date(t.w.time).toISOString() });
  };
  const s = inSandbox(t);
  assert.equal(await s.run(), "done");
  assert.deepEqual(s.sb.runs, ["work", "resume", "review", "resume", "review", "pr"]);
  assert.deepEqual(s.sb.creates, [BRANCH]);
  assert.equal(s.sb.closes, 1);
});

test("sandbox: a run that ends with a verdict makes exactly one", async () => {
  const t = world();
  t.w.ticket.state = TRIAGE;
  t.w.agent = async () => verdict("ready");
  const s = inSandbox(t);
  assert.equal(await s.run(), "triaged");
  assert.deepEqual(s.sb, { creates: [BRANCH], runs: ["work"], checkouts: [], closes: 1 });
});

test("sandbox: a job that never reaches an agent makes none", async () => {
  const t = world();
  t.w.ticket.state = IN_PROGRESS;
  const s = inSandbox(t);
  assert.equal(await s.run(), "skipped");
  assert.deepEqual(s.sb, { creates: [], runs: [], checkouts: [], closes: 0 });
});

test("sandbox: closed once when a station throws, is stopped, or times out; a bad result is a failure", async () => {
  const throws = world(); throws.w.agent = async () => { throw new Error("secret agent text"); };
  const bad = world(); bad.w.agent = async () => ({ status: "nope" }) as never;
  // Review Focus 3: a round of 6 open decisions, or done without a headline, fails like any unusable result.
  const tooMany = world(); tooMany.w.agent = async () => ({ ...ASK, decisions: Array.from({ length: 6 }, (_, i) => ({ ...PICK, text: `D${i}` })) });
  const noneOpen = world(); noneOpen.w.agent = async () => ({ ...ASK, decisions: [{ ...PICK, open: false }] });
  const noHeadline = world(); noHeadline.w.agent = async () => { const { headline: _, ...rest } = DONE as Extract<WorkResult, { status: "done" }>; return rest as never; };
  const stopped = world(); stopped.w.agent = async () => { stopped.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return stopped.w.untilAborted(MIN); };
  const timesOut = world(); timesOut.w.agent = async () => timesOut.w.untilAborted(121 * MIN);
  const failed: string[] = [];
  for (const t of [bad, tooMany, noneOpen, noHeadline])
    t.deps.log = (step, err) => { if (err !== undefined) failed.push(`${step} failed: ${describeError(err)}`); };
  for (const [t, result] of [[throws, "failed"], [bad, "failed"], [tooMany, "failed"], [noneOpen, "failed"], [noHeadline, "failed"], [stopped, "stopped"], [timesOut, "failed"]] as const) {
    const s = inSandbox(t);
    assert.equal(await s.run(), result);
    assert.equal(s.sb.closes, 1);
    assert.equal(s.sb.creates.length, 1);
    assert.ok(!t.activities.some((a) => a.type === "elicitation"));
    // The unusable result is shown to the person in the session, never in the log.
    const evidence = t.activities.filter((a) => a.type === "thought" && a.body.startsWith(resultEvidence("work", true)));
    assert.equal(evidence.length, [bad, tooMany, noneOpen, noHeadline].includes(t) ? 1 : 0);
  }
  assert.deepEqual(failed, Array(4).fill("the run failed: StructuredOutputError: Structured output tag <result> failed schema validation"));
});

// --- progress in the session ---

for (const [name, setup, outcome] of [
  ["stop", (t: World) => { t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; return t.w.untilAborted(MIN); }, "stopped"],
  ["failure", () => { throw new Error("boom"); }, "failed"],
  ["push failure", (t: World) => { t.w.fail.add("push"); return DONE; }, "failed"],
  ["PR failure", (t: World) => { t.w.fail.add("create"); return DONE; }, "failed"],
] as const) {
  test(`progress: after a ${name}, every step left is canceled before the closing message`, async () => {
    const t = world();
    t.w.agent = async () => {
      t.deps.progress.live(assistant(use("TodoWrite", { todos: [
        { content: "Read it", status: "completed", activeForm: "Reading it" },
        { content: "Build it", status: "in_progress", activeForm: "Building it" },
      ] })));
      return setup(t);
    };
    assert.equal(await t.run(), outcome);
    assert.deepEqual(t.w.plans.at(-1)!.slice(0, 2), [{ content: "Read it", status: "completed" }, { content: "Build it", status: "canceled" }]);
    assert.ok(!t.w.links.some((l) => l.startsWith(LINK.pr)));
    assert.equal(t.w.summaries.at(-1), outcome === "stopped" ? HEADLINE.stopped : HEADLINE.failed);
  });
}

test("progress: the live line posts at most once per 20-second window, the latest event, ephemeral and redacted", async () => {
  const t = world();
  t.w.agent = async () => {
    t.deps.progress.live(assistant(use("Read", { file_path: "src/a.ts" })));
    t.deps.progress.live(assistant(use("Grep", { pattern: "b" })));
    t.deps.progress.live(assistant(use("Bash", { command: "echo sk-ant-SECRET && npm test" })));
    await new Promise((r) => setImmediate(r));
    await t.advance(MIN);
    return DONE;
  };
  assert.equal(await t.run(), "done");
  assert.deepEqual(t.w.actions.map(({ at, ...a }) => [at - T0, a]), [
    [0, { action: LIVE.read, parameter: "src/a.ts", ephemeral: true }],
    [MIN, { action: LIVE.run, parameter: "echo [redacted] && npm test", ephemeral: true }],
  ]);
});

test("progress: a live line still waiting when the agent ends is dropped, so the hand-off ends the turn", async () => {
  const t = world();
  t.w.agent = async () => {
    t.deps.progress.live(assistant(use("Read", { file_path: "src/a.ts" })));
    t.deps.progress.live(assistant(use("Read", { file_path: "src/b.ts" })));
    return DONE;
  };
  assert.equal(await t.run(), "done");
  await t.advance(MIN);
  assert.deepEqual(t.w.actions.map((a) => a.parameter), ["src/a.ts"]);
  assert.equal(t.timers.size, 0);
});

test("progress: every progress call failing never changes the run, and logs fixed step names only", async () => {
  const t = world();
  for (const f of ["plan", "summary", "action", "thought", "link"]) t.w.fail.add(f);
  t.w.agent = async () => {
    t.deps.progress.live(assistant(use("Read", { file_path: "src/a.ts" })));
    await t.advance(25 * MIN);
    return DONE;
  };
  assert.equal(await t.run(), "done");
  assert.equal(t.last().body, HANDED_OFF);
  for (const l of t.logs) assert.doesNotMatch(l, /secret/);
  for (const step of ["setting the summary", "updating the checklist", "posting the live line", "posting a check-in", "adding a link"])
    assert.ok(t.logs.includes(step), step);
});

// --- a session kept between jobs ---

const KEPT = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const kept = (more: Partial<SavedSession> = {}): SavedSession => ({
  sessionId: KEPT, branch: BRANCH, dir: "-wt", readUntil: "2026-12-01T09:00:00.000Z", transcript: "{}\n", ...more,
});
// A store holding `saved`, recording what the job loads and saves.
const keep = (t: World, saved: SavedSession | null, o: { loadFails?: boolean; saveFails?: boolean } = {}) => {
  const log = { loads: [] as string[], saves: [] as { issueId: string; s: { sessionId: string; branch: string; readUntil: string } }[] };
  t.deps.sessions = {
    load: async (issueId) => { log.loads.push(issueId); if (o.loadFails) throw new Error("secret detail"); return saved; },
    save: async (issueId, s) => { if (o.saveFails) throw new Error("secret detail"); log.saves.push({ issueId, s }); },
  };
  return log;
};
const replied = (t: World, body: string, at = payload.requestedAt) => t.w.session.messages.push({ from: "person", body, at });

test("a reply after the job ended resumes the saved session with only the messages it has not read", async () => {
  const t = world();
  const store = keep(t, kept());
  t.w.session.messages = [
    { from: "person", body: "read already", at: "2026-12-01T08:59:00.000Z" },
    { from: "agent", body: "Answered.", at: "2026-12-01T09:00:00.000Z" },
    { from: "person", body: "sent while it ended", at: "2026-12-01T09:30:00.000Z" },
  ];
  replied(t, "now change the colour");
  assert.equal(await t.run(), "done");
  assert.deepEqual(store.loads, [payload.issueId]);
  assert.deepEqual(t.w.workInputs[0], {
    branch: BRANCH, prompt: buildReplyPrompt("sent while it ended\n\nnow change the colour"), resume: KEPT, restore: { dir: "-wt", transcript: "{}\n" },
  });
  assert.ok(t.calls.includes("resume") && !t.calls.includes("work"));
  fixedLogs(t);
});

test("the job saves its working session at the end, with the newest message it read", async () => {
  const t = world();
  const store = keep(t, null);
  replied(t, "build it");
  assert.equal(await t.run(), "done");
  assert.deepEqual(store.saves, [{ issueId: payload.issueId, s: { sessionId: SESSION, branch: BRANCH, readUntil: payload.requestedAt } }]);
  // The fresh session ran, since nothing was saved.
  assert.equal(t.w.workInputs[0].resume, undefined);
});

test("an answer and an ask that times out are saved too, so a later reply continues them", async () => {
  for (const result of [{ status: "answer", answer: "Two options.", decisions: [] } as WorkResult, ASK]) {
    const t = world();
    const store = keep(t, null);
    t.deps.lingerMs = 0;
    replied(t, "what do you think?");
    t.w.agent = async () => result;
    await t.run();
    assert.equal(store.saves.length, 1, result.status);
  }
});

test("a delegation with no message, a session on another branch, or nothing unread starts a fresh session", async () => {
  const cases: [string, (t: World) => void][] = [
    ["delegation", () => {}],
    ["another branch", (t) => replied(t, "go")],
    ["nothing unread", (t) => replied(t, "go")],
  ];
  for (const [name, setup] of cases) {
    const t = world();
    keep(t, name === "another branch" ? kept({ branch: "amy/other" }) : name === "nothing unread" ? kept({ readUntil: payload.requestedAt }) : kept());
    setup(t);
    assert.equal(await t.run(), "done", name);
    assert.equal(t.w.workInputs.length, 1, name);
    assert.equal(t.w.workInputs[0].resume, undefined, name);
  }
});

test("a saved session that fails to load or resume falls back to a fresh session from the ledger", async () => {
  const t1 = world();
  keep(t1, kept(), { loadFails: true });
  replied(t1, "go");
  assert.equal(await t1.run(), "done");
  assert.deepEqual(t1.w.workInputs.map((i) => i.resume), [undefined]);
  assert.ok(t1.logs.includes("reading the saved session"));

  const t2 = world();
  keep(t2, kept());
  replied(t2, "go");
  t2.w.agent = async (a) => { if (a.resume) throw new Error("secret detail"); return DONE; };
  assert.equal(await t2.run(), "done");
  assert.deepEqual(t2.w.workInputs.map((i) => i.resume), [KEPT, undefined]);
  assert.ok(t2.w.workInputs[1].prompt.includes("REQUEST\ngo"));
  fixedLogs(t2);
});

test("a stop during the saved session's resume starts no fresh session", async () => {
  const t = world();
  keep(t, kept());
  replied(t, "go");
  t.w.agent = async () => { t.w.session.stopRequestedAt = new Date(t.w.time).toISOString(); return t.untilAborted(2 * MIN); };
  assert.equal(await t.run(), "stopped");
  assert.deepEqual(t.w.workInputs.map((i) => i.resume), [KEPT]);
});

test("saving the session is best effort; no session id, nothing saved", async () => {
  const t1 = world();
  keep(t1, null, { saveFails: true });
  assert.equal(await t1.run(), "done");
  assert.ok(t1.logs.includes("saving the session"));

  const t2 = world();
  const store = keep(t2, null);
  t2.w.sessionOut = null;
  assert.equal(await t2.run(), "done");
  assert.deepEqual(store.saves, []);
});
