import { test } from "node:test";
import assert from "node:assert/strict";
import { asLoopResult, DECISIONS_MAX, resumeWork, SUMMARY_MAX, work, workSchema, WORK_STATION, WORK_TIMEOUT_MS, type WorkResult } from "../../src/stations/work.ts";
import { decideBody } from "../../src/voice.ts";
import type { Ticket } from "../../src/linear.ts";
import type { AgentInput, GitDeps, Kit } from "../../src/foreman.ts";

const state = { id: "s", name: "Todo", type: "unstarted", position: 0 };
const ticket: Ticket = {
  id: "i1", identifier: "ENG-1", title: "Add it", description: "d", url: "u", branchName: "amy/eng-1",
  delegateId: "app", parent: null, blockers: [], state, teamStates: [state], labels: [], comments: [],
};

const yours = (n: number) => Array.from({ length: n }, (_, i) => ({ by: "you", open: true, text: `Pick ${i}`, why: "Because." }));
const ask = (decisions: unknown[]) => ({ status: "ask", lead: "Two calls first.", brief: "B", decisions });

test("workSchema rejects ask with no open decision of the person's", () => {
  assert.equal(workSchema.safeParse(ask([])).success, false);
  assert.equal(workSchema.safeParse(ask([{ by: "you", open: false, text: "t", why: "w" }])).success, false);
  assert.equal(workSchema.safeParse(ask([{ by: "me", open: true, text: "t", why: "w" }])).success, false);
  assert.equal(workSchema.safeParse(ask(yours(1))).success, true);
});

test("workSchema rejects ask with six", () => {
  assert.equal(workSchema.safeParse(ask(yours(5))).success, true);
  assert.equal(workSchema.safeParse(ask(yours(6))).success, false);
});

test("workSchema holds at most DECISIONS_MAX decisions", () => {
  const many = (n: number) => ({ status: "answer", answer: "A", decisions: yours(n).map((d) => ({ ...d, open: false })) });
  assert.equal(workSchema.safeParse(many(DECISIONS_MAX)).success, true);
  assert.equal(workSchema.safeParse(many(DECISIONS_MAX + 1)).success, false);
});

test("workSchema: a decision of mine is never open", () => {
  const r = workSchema.parse({ status: "answer", answer: "A", decisions: [{ by: "me", open: true, text: "t", why: "w" }] });
  assert.equal(r.status === "answer" && r.decisions[0].open, false);
});

test("workSchema rejects done without a headline", () => {
  const done = { status: "done", headline: "shout() added", summary: "S", brief: "B" };
  assert.equal(workSchema.safeParse(done).success, true);
  assert.equal(workSchema.safeParse({ ...done, headline: undefined }).success, false);
  assert.equal(workSchema.safeParse({ ...done, headline: "" }).success, false);
  assert.equal(workSchema.safeParse({ ...done, headline: "x".repeat(61) }).success, false);
});

test("workSchema caps a done summary at SUMMARY_MAX characters", () => {
  const done = { status: "done", headline: "h", summary: "x".repeat(SUMMARY_MAX), brief: "B" };
  assert.equal(SUMMARY_MAX, 300);
  assert.equal(workSchema.safeParse(done).success, true);
  assert.equal(workSchema.safeParse({ ...done, summary: "x".repeat(SUMMARY_MAX + 1) }).success, false);
});

test("WORK_STATION: its own name, model, schema and limit", () => {
  assert.deepEqual([WORK_STATION.name, WORK_STATION.model, WORK_STATION.schema, WORK_STATION.timeoutMs],
    ["work", "claude-opus-5-5", workSchema, 120 * 60_000]);
});

const done: WorkResult = { status: "done", headline: "h", summary: "S", checks: [], brief: "B", decisions: [] };

function setup(o: { stopped?: boolean } = {}) {
  const seen: { branch?: string; prompt?: string; limitMs?: number; input?: AgentInput & { resume?: string } } = {};
  const git = {
    lookBranch: () => ({ exists: false, pr: null }),
    prepareBranch: async () => "start-sha",
    countCommits: async (from: string | null) => (from === "start-sha" ? 2 : 9),
  } as unknown as GitDeps;
  const kit: Kit = {
    me: "app", messages: [], log: () => {},
    watch: async (branch, prompt, limitMs, agent) => {
      Object.assign(seen, { branch, prompt, limitMs });
      return agent({ branch, prompt, signal: new AbortController().signal });
    },
  };
  const runWork = async (a: AgentInput & { resume?: string }) => { seen.input = a; return { result: done, sessionId: "sess-1" }; };
  return { seen, git, kit, runWork, isStopped: async () => o.stopped ?? false };
}

const o = { inTriage: false, ledger: null, request: "go" };

test("work() returns the result, the session id and the commit counts", async () => {
  const t = setup();
  const run = await work(ticket, t.kit, { git: t.git, runWork: t.runWork }, t.isStopped, o);
  assert.equal(run.result, done);
  assert.equal(run.sessionId, "sess-1");
  assert.equal(run.start, "start-sha");
  assert.deepEqual([run.newCommits, run.toDeliver, run.error, run.stopped], [2, 2, false, false]);
  assert.equal(t.seen.branch, "amy/eng-1");
  assert.equal(t.seen.limitMs, WORK_TIMEOUT_MS);
  assert.ok(t.seen.prompt?.includes("REQUEST\ngo\n"));
  assert.equal(t.seen.input?.resume, undefined);
});

test("work() marks a stop", async () => {
  const t = setup({ stopped: true });
  const run = await work(ticket, t.kit, { git: t.git, runWork: t.runWork }, t.isStopped, o);
  assert.equal(run.stopped, true);
  assert.equal(run.error, false);
});

test("resumeWork passes the session id as resume", async () => {
  const t = setup();
  const out = await resumeWork(t.kit, { runWork: t.runWork }, { branch: "amy/eng-1", sessionId: "sess-0", prompt: "P", limitMs: 5 });
  assert.deepEqual(out, { result: done, sessionId: "sess-1" });
  assert.deepEqual([t.seen.branch, t.seen.prompt, t.seen.limitMs, t.seen.input?.resume], ["amy/eng-1", "P", 5, "sess-0"]);
});

test("asLoopResult maps ask to a blocked question built by decideBody", () => {
  const decisions = [
    { by: "me" as const, open: false, text: "Mine", why: "w" },
    { by: "you" as const, open: true, text: "Poll from the job", why: "Nothing new to set up." },
    { by: "you" as const, open: false, text: "Settled", why: "w" },
    { by: "you" as const, open: true, text: "Drop late replies", why: "A restart is new." },
  ];
  assert.deepEqual(asLoopResult({ status: "ask", lead: "L", brief: "B", decisions }), {
    status: "blocked",
    question: decideBody("L", [{ text: "Poll from the job", why: "Nothing new to set up." }, { text: "Drop late replies", why: "A restart is new." }]),
  });
  assert.deepEqual(asLoopResult(done), { status: "done", summary: "S", checks: [] });
  assert.deepEqual(asLoopResult({ status: "answer", answer: "A", decisions: [] }), { status: "blocked", question: "A" });
  assert.deepEqual(asLoopResult({ status: "verdict", verdict: "human", headline: "h", message: "M", brief: "B", decisions: [] }),
    { status: "blocked", question: "M" });
});
