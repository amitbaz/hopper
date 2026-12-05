import { test } from "node:test";
import assert from "node:assert/strict";
import { payloadSchema } from "../../../src/foreman.ts";
import { startSpecWave } from "../../../src/lines/ship-spec/start.ts";
import { notesComment, outcomeComment } from "../../../src/lines/ship-spec/text.ts";
import { FAILED, SAFE, SPEC_STARTED, STOPPED_SPEC, building, failure, specAlreadyMerged, specStuck } from "../../../src/voice.ts";
import {
  DONE, HOSTILE, IN_PROGRESS, ME, PR_URL, RUN_URL, SESSION_ID, SPEC_BRANCH, SPEC_ID, payload, specRef, specWorld, uuid,
} from "./fakes.ts";

const carry = { priorStateId: "todo", setAside: [] as string[] };
const MIN = 60_000;
const cont = (setAside: string[] = []) => ({ ...payload, spec: { ...carry, setAside } });
// A spec an earlier wave started: In Progress, its branch on origin.
const running = (t: ReturnType<typeof specWorld>) => {
  t.w.tickets[SPEC_ID].state = IN_PROGRESS;
  t.w.remote.add(SPEC_BRANCH);
};
const SYNC = `merge:${SPEC_BRANCH}<refs/remotes/origin/main`;
const blockOn = (t: ReturnType<typeof specWorld>, n: number, by: number) =>
  t.w.tickets[uuid(n)].blockers.push({ id: uuid(by), identifier: `SPEC-${by}`, url: "", stateType: "unstarted" });

test("continuation whose tickets all closed: done with what merged, else failed", async () => {
  const t = specWorld();
  for (const id of t.w.children) t.w.tickets[id].state = DONE;
  running(t);
  t.w.trailers[SPEC_BRANCH] = [uuid(2)];
  assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "done" });
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, `write-pr:${SPEC_BRANCH}`, `pr:create:${SPEC_BRANCH}`, "link", "state:SPEC-1:rev", "response", "save:SPEC-1:true",
  ]);

  const f = specWorld();
  for (const id of f.w.children) f.w.tickets[id].state = DONE;
  running(f);
  assert.deepEqual(await startSpecWave(cont(), f.deps), { mode: "ended", result: "failed" });
  assert.deepEqual(f.w.calls, ["save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, "state:SPEC-1:todo", "error", "save:SPEC-1:true"]);
  assert.equal(f.last().body, failure(FAILED.noOpenTickets, RUN_URL, SAFE.specBranchUntouched));
});

test("fresh spec: In Progress, spec branch pushed, first wave of ready tickets", async () => {
  const t = specWorld();
  blockOn(t, 4, 3);
  const r = await startSpecWave(payload, t.deps);
  assert.deepEqual(r, {
    mode: "wave", wave: [{ issueId: uuid(2), identifier: "SPEC-2", notesCommentId: null }], spec: { priorStateId: "todo", setAside: [] },
  });
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, `push:${SPEC_BRANCH}`,
    "eyes:SPEC-1", "state:SPEC-1:prog", "link", "thought", "response",
  ]);
  assert.deepEqual(t.w.saved[0], { issueId: SPEC_ID, sessionId: SESSION_ID, todoStateId: "todo", inProgressStateId: "prog", reported: false });
  assert.deepEqual(t.w.activities.map((a) => a.body), [SPEC_STARTED, building([specRef(2)])]);
  assert.equal(t.w.timers.size, 0);
});

test("an error before the push says the spec branch is untouched; one after it says nothing about the branch", async () => {
  const before = specWorld();
  before.w.fail.add("push");
  assert.deepEqual(await startSpecWave(payload, before.deps), { mode: "ended", result: "failed" });
  assert.equal(before.last().body, failure(FAILED.runError, RUN_URL, SAFE.specBranchUntouched));

  const after = specWorld();
  after.w.fail.add("setState");
  assert.deepEqual(await startSpecWave(payload, after.deps), { mode: "ended", result: "failed" });
  assert.ok(after.w.calls.includes(`push:${SPEC_BRANCH}`));
  assert.equal(after.last().body, failure(FAILED.runError, RUN_URL));
});

test("fresh dispatch for a spec already In Progress: skipped, no writes", async () => {
  const t = specWorld();
  running(t);
  assert.deepEqual(await startSpecWave(payload, t.deps), { mode: "ended", result: "skipped" });
  assert.deepEqual(t.w.calls, []);
  assert.equal(t.w.logs.length, 1);
  assert.equal(t.w.logs[0], "skipped: the ticket does not meet the start conditions");

  const left = specWorld();
  left.w.left = true;
  assert.deepEqual(await startSpecWave(payload, left.deps), { mode: "ended", result: "skipped" });
  assert.deepEqual(left.w.calls, []);
});

test("continuation for a spec no longer In Progress: skipped, no writes", async () => {
  const t = specWorld();
  t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "skipped" });
  assert.deepEqual(t.w.calls, []);
});

test("a continuation from another repo is skipped with no writes", async () => {
  for (const labels of [[{ name: "other/app", parent: "repo" }], [], [{ name: "acme/app", parent: "repo" }, { name: "other/app", parent: "repo" }]]) {
    const t = specWorld();
    running(t);
    t.w.tickets[SPEC_ID].labels = labels;
    assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "skipped" });
    assert.deepEqual(t.w.calls, []);
    assert.deepEqual(t.w.logs, ["skipped: the repo label names another repository"]);
  }
  const t = specWorld();
  running(t);
  t.deps.repo = "Other/App";
  assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "skipped" });
  assert.deepEqual(t.w.calls, []);
});

test("continuation, spec In Progress but undelegated: stopped, spec restored, closing message", async () => {
  const t = specWorld();
  running(t);
  t.w.tickets[SPEC_ID].delegateId = "someone";
  assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "stopped" });
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", "state:SPEC-1:todo", "response", "save:SPEC-1:true"]);
  assert.equal(t.w.tickets[SPEC_ID].delegateId, "someone");
});

test("continuation stopped while queued: run-state first, spec restored, delegate removed, then the closing message", async () => {
  const t = specWorld();
  running(t);
  t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "stopped" });
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", "state:SPEC-1:todo", "undelegate:SPEC-1", "response", "save:SPEC-1:true"]);
  assert.equal(t.last().body, STOPPED_SPEC);
});

test("fresh request stopped while queued: conditions first; a passing one stops, a failing one is left alone", async () => {
  const t = specWorld();
  t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  assert.deepEqual(await startSpecWave(payload, t.deps), { mode: "ended", result: "stopped" });
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", "undelegate:SPEC-1", "response", "save:SPEC-1:true"]);

  const u = specWorld();
  u.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  u.w.tickets[SPEC_ID].labels = [];
  assert.deepEqual(await startSpecWave(payload, u.deps), { mode: "ended", result: "skipped" });
  assert.deepEqual(u.w.calls, []);
  assert.equal(u.w.tickets[SPEC_ID].delegateId, ME);
});

test("a continuation carries ids only", () => {
  const ok = { ...payload, spec: { priorStateId: uuid(50), setAside: [uuid(2)] } };
  assert.equal(payloadSchema.safeParse(ok).success, true);
  assert.equal(payloadSchema.safeParse({ ...ok, spec: { ...ok.spec, priorStateId: "todo" } }).success, false);
  assert.equal(payloadSchema.safeParse({ ...ok, spec: { ...ok.spec, setAside: ["SPEC-2 $(id)"] } }).success, false);
});

test("fresh run ignores old set-aside; a continuation honors it", async () => {
  const fresh = specWorld();
  fresh.w.tickets[uuid(2)].comments.push({ id: "c1", author: "f", authorId: ME, authorUrl: null, body: outcomeComment("question", "Which?"), createdAt: "2026-11-30T00:00:00.000Z" });
  const r = await startSpecWave(payload, fresh.deps);
  assert.equal(r.mode, "wave");
  assert.deepEqual(r.mode === "wave" && r.wave.map((e) => e.identifier), ["SPEC-2", "SPEC-4"]);

  const t = specWorld();
  running(t);
  const c = await startSpecWave(cont([uuid(2)]), t.deps);
  assert.deepEqual(c, {
    mode: "wave", wave: [{ issueId: uuid(4), identifier: "SPEC-4", notesCommentId: null }], spec: { priorStateId: "todo", setAside: [uuid(2)] },
  });
  // No reaction, move or link again: the spec run already shows them.
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, SYNC, `push:${SPEC_BRANCH}`, "response"]);
});

test("default branch conflict: merger agent; still not contained: failed, spec restored", async () => {
  const t = specWorld();
  running(t);
  t.w.mergeOk["refs/remotes/origin/main"] = false;
  assert.deepEqual(await startSpecWave(cont(), t.deps), { mode: "ended", result: "failed" });
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, SYNC, `merge-agent:${SPEC_BRANCH}`, "state:SPEC-1:todo", "error", "save:SPEC-1:true"]);
  assert.ok(t.w.agentInputs[0].prompt.includes('1. git merge --no-ff -m "Merge origin/main" origin/main\n'));
  assert.equal(t.last().body, failure(FAILED.defaultBranchMerge, RUN_URL, SAFE.specBranchUntouched));

  // Resolved by the agent: the wave goes on.
  const ok = specWorld();
  running(ok);
  ok.w.mergeOk["refs/remotes/origin/main"] = false;
  ok.w.contains = true;
  assert.equal((await startSpecWave(cont(), ok.deps)).mode, "wave");
  assert.ok(ok.w.calls.includes(`push:${SPEC_BRANCH}`));
});

test("two-ticket wave: planner notes posted on the spec, hold-back applied, at least one kept", async () => {
  const t = specWorld();
  t.w.tickets[uuid(4)].comments = [];
  t.w.plan = async () => ({ notes: "Call it blockedOn.", holdBack: [{ identifier: "SPEC-4", reason: "collides" }] });
  const r = await startSpecWave(payload, t.deps);
  assert.deepEqual(r.mode === "wave" && r.wave, [{ issueId: uuid(2), identifier: "SPEC-2", notesCommentId: "comment-1" }]);
  assert.deepEqual(t.w.calls.slice(-4), [`prepare:factory-plan:${SPEC_BRANCH}`, "plan:factory-plan", "comment:SPEC-1", "response"]);
  assert.equal(t.w.tickets[SPEC_ID].comments.at(-1)!.body, notesComment("Call it blockedOn."));
  const prompt = t.w.agentInputs[0].prompt;
  assert.ok(prompt.includes("--- SPEC-2\n") && prompt.includes("--- SPEC-4 (not triaged yet)\n"));

  const all = specWorld();
  all.w.plan = async () => ({ notes: "N", holdBack: [{ identifier: "SPEC-2", reason: "x" }, { identifier: "SPEC-4", reason: "y" }] });
  const a = await startSpecWave(payload, all.deps);
  assert.deepEqual(a.mode === "wave" && a.wave.map((e) => e.identifier), ["SPEC-2"]);
});

test("the planner's branch is cut from the spec branch after the default-branch sync and push", async () => {
  const t = specWorld();
  running(t);
  await startSpecWave(cont(), t.deps);
  const at = (c: string) => t.w.calls.indexOf(c);
  assert.ok(at(SYNC) < at(`push:${SPEC_BRANCH}`));
  assert.ok(at(`push:${SPEC_BRANCH}`) < at(`prepare:factory-plan:${SPEC_BRANCH}`));
});

test("planner throws: wave goes on without notes", async () => {
  for (const plan of [async () => { throw new Error("secret"); }, async () => ({ notes: "", holdBack: [] }) as never]) {
    const t = specWorld();
    t.w.plan = plan;
    const r = await startSpecWave(payload, t.deps);
    assert.deepEqual(r.mode === "wave" && r.wave, [
      { issueId: uuid(2), identifier: "SPEC-2", notesCommentId: null }, { issueId: uuid(4), identifier: "SPEC-4", notesCommentId: null },
    ]);
    assert.ok(t.w.logs.includes("planning"));
    assert.ok(!t.w.calls.some((c) => c.startsWith("comment:")));
  }
});

test("all merged and PR open: response with the PR link, no sync, push, agent or state change", async () => {
  const t = specWorld();
  t.w.remote.add(SPEC_BRANCH);
  t.w.prs[SPEC_BRANCH] = { number: 7, state: "OPEN" };
  t.w.trailers[SPEC_BRANCH] = t.w.children.slice();
  for (const id of t.w.children) t.w.tickets[id].state = IN_PROGRESS;
  t.w.mergeOk["refs/remotes/origin/main"] = false; // a sync would run the merger agent
  assert.deepEqual(await startSpecWave(payload, t.deps), { mode: "ended", result: "done" });
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, "response"]);
  assert.equal(t.last().body, specAlreadyMerged(PR_URL));
});

test("nothing ready: stuck elicitation lists busy and waiting tickets, spec restored", async () => {
  const t = specWorld();
  running(t);
  t.w.tickets[uuid(2)].comments.push({ id: "c1", author: "f", authorId: ME, authorUrl: null, body: outcomeComment("question", "Which color?"), createdAt: "2026-12-01T10:00:00.000Z" });
  t.w.tickets[uuid(4)].state = IN_PROGRESS; // delegated alone earlier
  assert.deepEqual(await startSpecWave(cont([uuid(2)]), t.deps), { mode: "ended", result: "stuck" });
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `prepare:${SPEC_BRANCH}`, SYNC, `push:${SPEC_BRANCH}`, "state:SPEC-1:todo", "elicitation", "save:SPEC-1:true",
  ]);
  assert.equal(t.last().body, specStuck({
    setAside: [{ ticket: specRef(2), label: "Question", text: "Which color?" }], busy: [specRef(4)], waiting: [specRef(3)],
  }));
  assert.equal(t.w.tickets[SPEC_ID].delegateId, ME);
});

test("outputs hold ids only", async () => {
  const t = specWorld();
  for (const n of [2, 4]) Object.assign(t.w.tickets[uuid(n)], { title: HOSTILE, description: HOSTILE, branchName: "amy/x" });
  t.w.tickets[SPEC_ID].title = HOSTILE;
  const json = JSON.stringify(await startSpecWave(payload, t.deps));
  assert.match(json, /"notesCommentId":"comment-1"/);
  for (const part of HOSTILE.split(/\s+/)) assert.ok(!json.includes(part), part);
  assert.match(json, /^[\w\-":,{}\[\]. ]*$/);
});


// --- the checklist ---

const steps = (...s: [string, string][]) => s.map(([content, status]) => ({ content, status }));

test("checklist: a one-ticket wave skips planning, then the build starts; the session title is the spec", async () => {
  const t = specWorld();
  blockOn(t, 4, 3);
  assert.equal((await startSpecWave(payload, t.deps)).mode, "wave");
  assert.deepEqual(t.w.plans, [
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "pending"], ["Merge wave 1", "pending"], ["Pull request", "pending"]),
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "inProgress"], ["Merge wave 1", "pending"], ["Pull request", "pending"]),
  ]);
  assert.deepEqual(t.w.summaries, ["The spec"]);
});

test("checklist: a planned wave completes its plan step; a continuation shows earlier waves done", async () => {
  const t = specWorld();
  running(t);
  const r = await startSpecWave({ ...payload, spec: { ...carry, wave: 2 } }, t.deps);
  assert.equal(r.mode === "wave" && r.spec.wave, 2);
  const done = (n: number) => steps([`Plan wave ${n}`, "completed"], [`Build wave ${n}`, "completed"], [`Merge wave ${n}`, "completed"]);
  assert.deepEqual(t.w.plans.at(-1), [
    ...done(1), ...steps(["Plan wave 2", "completed"], ["Build wave 2", "inProgress"], ["Merge wave 2", "pending"], ["Pull request", "pending"]),
  ]);
  assert.deepEqual(t.w.summaries, []);
});

test("checklist: a stop during planning cancels every step left", async () => {
  const t = specWorld();
  t.w.plan = async () => { t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z"; await t.w.advance(MIN); return { notes: "x", holdBack: [] }; };
  assert.deepEqual(await startSpecWave(payload, t.deps), { mode: "ended", result: "stopped" });
  assert.deepEqual(t.w.plans.at(-1),
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "canceled"], ["Merge wave 1", "canceled"], ["Pull request", "canceled"]));
});
