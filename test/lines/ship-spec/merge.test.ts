import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildOutcome } from "../../../src/lines/ship-spec/build.ts";
import { mergeWave, readOutcomes } from "../../../src/lines/ship-spec/merge.ts";
import { outcomeComment } from "../../../src/lines/ship-spec/text.ts";
import { FAILED, SAFE, evidenceLines, failure, mergedNext, specBuilt, specStuck } from "../../../src/voice.ts";
import { HOSTILE, IN_PROGRESS, ME, PR_URL, RUN_URL, SPEC_BRANCH, SPEC_ID, TODO, payload, specRef, specWorld, uuid } from "./fakes.ts";

const carry = { priorStateId: "todo", setAside: [] as string[] };
const p = { ...payload, spec: carry };
const MIN = 60_000;
const entry = (n: number) => ({ issueId: uuid(n), identifier: `SPEC-${n}`, notesCommentId: null });
const out = (n: number, kind: BuildOutcome["kind"] = "built"): BuildOutcome => ({ issueId: uuid(n), kind, priorStateId: "todo" });
const br = (n: number) => `amy/spec-${n}`;

// A wave just built: the spec In Progress, its branch on origin, each built ticket In Progress with its branch pushed.
function merging(built: number[]) {
  const t = specWorld();
  t.w.tickets[SPEC_ID].state = IN_PROGRESS;
  t.w.remote.add(SPEC_BRANCH);
  for (const n of built) {
    t.w.tickets[uuid(n)].state = IN_PROGRESS;
    t.w.tickets[uuid(n)].comments.push({ id: "c1", author: "f", authorId: ME, authorUrl: null, body: outcomeComment("built", `Did ${n}.`), createdAt: "2026-12-01T09:00:00.000Z" });
    t.w.remote.add(br(n));
  }
  return t;
}
const next = (setAside: string[] = []) => ({ ...payload, spec: { priorStateId: "todo", setAside, wave: 2 } });

test("one built ticket: plain merge, pushed, branch deleted, next wave dispatched with the original requestedAt", async () => {
  const t = merging([2]);
  t.w.children = [uuid(2), uuid(3)];
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], t.deps), "wave");
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `track:${SPEC_BRANCH}`, `track:${br(2)}`, `merge:${SPEC_BRANCH}<${br(2)}`,
    `push:${SPEC_BRANCH}`, `delete:${br(2)}`, "response", "dispatch", "save:SPEC-1:true",
  ]);
  assert.deepEqual(t.w.saved[0], { issueId: SPEC_ID, sessionId: payload.sessionId, todoStateId: "todo", inProgressStateId: "prog", reported: false });
  assert.deepEqual(t.w.trailers[SPEC_BRANCH], [uuid(2)]);
  assert.equal(t.last().body, mergedNext([specRef(2)], [specRef(3)]));
  assert.deepEqual(t.w.dispatched, [next()]);
  assert.equal(t.w.tickets[uuid(2)].state.id, "prog");
});

test("two built tickets: merger agent with items in sortOrder and exact messages", async () => {
  const t = merging([2, 4]);
  t.w.mergeAgent = async () => { t.w.trailers[SPEC_BRANCH] = [uuid(2), uuid(4)]; return { unmergedReason: "", checks: [] }; };
  assert.equal(await mergeWave(p, [entry(4), entry(2)], carry, [out(4), out(2)], t.deps), "wave");
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `track:${SPEC_BRANCH}`, `track:${br(2)}`, `track:${br(4)}`, `merge-agent:${SPEC_BRANCH}`,
    `push:${SPEC_BRANCH}`, `delete:${br(2)}`, `delete:${br(4)}`, "response", "dispatch", "save:SPEC-1:true",
  ]);
  const prompt = t.w.agentInputs[0].prompt;
  assert.ok(prompt.includes(`INTO\n${SPEC_BRANCH}\n`));
  assert.ok(prompt.includes([
    `1. git merge --no-ff -m "Merge SPEC-2" -m "Factory-Ticket: ${uuid(2)}" ${br(2)}`,
    `2. git merge --no-ff -m "Merge SPEC-4" -m "Factory-Ticket: ${uuid(4)}" ${br(4)}`,
  ].join("\n")));
  assert.equal(t.last().body, mergedNext([specRef(2), specRef(4)], [specRef(3)]));
  assert.equal(t.w.timers.size, 0);
});

test("not merged: comment, restored to its prior state, set aside, dependents not dispatched", async () => {
  const t = merging([2, 4]);
  t.w.mergeAgent = async () => { t.w.trailers[SPEC_BRANCH] = [uuid(4)]; return { unmergedReason: "SPEC-2 conflicts in a.ts.", checks: [] }; };
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2), out(4)], t.deps), "stuck");
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `track:${SPEC_BRANCH}`, `track:${br(2)}`, `track:${br(4)}`, `merge-agent:${SPEC_BRANCH}`,
    "state:SPEC-2:todo", "comment:SPEC-2", `push:${SPEC_BRANCH}`, `delete:${br(4)}`,
    "state:SPEC-1:todo", "elicitation", "save:SPEC-1:true",
  ]);
  assert.equal(t.w.tickets[uuid(2)].comments.at(-1)!.body, outcomeComment("not merged", "SPEC-2 conflicts in a.ts."));
  assert.equal(t.last().body, specStuck({
    setAside: [{ ticket: specRef(2), label: "Not merged", text: "SPEC-2 conflicts in a.ts." }], busy: [], waiting: [specRef(3)],
  }));
  assert.deepEqual(t.w.dispatched, []);

  // A one-ticket wave whose merge conflicts; the comment failing does not block the restore.
  const o = merging([2]);
  o.w.mergeOk[br(2)] = false;
  o.w.fail.add("comment");
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], o.deps), "wave");
  assert.equal(o.w.tickets[uuid(2)].state.id, "todo");
  assert.ok(o.w.logs.includes("posting the outcome"));
  assert.ok(!o.w.calls.some((c) => c.startsWith("delete:")));
  assert.deepEqual(o.w.dispatched, [next([uuid(2)])]);
  assert.equal(o.last().body, mergedNext([], [specRef(4)]));

  const c = merging([2]);
  c.w.mergeOk[br(2)] = false;
  await mergeWave(p, [entry(2)], carry, [out(2)], c.deps);
  assert.equal(c.w.tickets[uuid(2)].comments.at(-1)!.body,
    outcomeComment("not merged", FAILED.notMerged));
});

test("set-aside carried to the next dispatch", async () => {
  const t = merging([2]);
  const earlier = uuid(50);
  assert.equal(await mergeWave(p, [entry(2), entry(4)], { ...carry, setAside: [earlier] }, [out(2), out(4, "set-aside")], t.deps), "wave");
  assert.deepEqual(t.w.dispatched, [next([earlier, uuid(4)])]);
  assert.ok(!t.w.calls.includes("comment:SPEC-4"));
  assert.equal(t.last().body, mergedNext([specRef(2)], [specRef(3)]));
});

test("missing outcome: failed comment, set aside", async () => {
  const t = merging([2]);
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2)], t.deps), "wave");
  assert.equal(t.w.tickets[uuid(4)].comments.at(-1)!.body, outcomeComment("failed", FAILED.builderNoResult));
  assert.deepEqual(t.w.calls.slice(0, 2), ["save:SPEC-1:false", "comment:SPEC-4"]);
  assert.deepEqual(t.w.dispatched, [next([uuid(4)])]);
});

test("one ticket stopped by a person, spec running: set aside, the rest merged", async () => {
  const t = merging([4]);
  t.w.tickets[uuid(2)].state = TODO;
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2, "stopped"), out(4)], t.deps), "stuck");
  assert.ok(t.w.calls.includes(`merge:${SPEC_BRANCH}<${br(4)}`));
  assert.ok(!t.w.calls.includes("comment:SPEC-2"));
  assert.ok(!t.w.calls.includes(`track:${br(2)}`));
  assert.deepEqual(t.w.trailers[SPEC_BRANCH], [uuid(4)]);
  assert.equal(t.last().type, "elicitation");
});

test("last wave: done finishes with the PR, no dispatch", async () => {
  const t = merging([3]);
  for (const n of [2, 4]) t.w.tickets[uuid(n)].state = IN_PROGRESS;
  t.w.trailers[SPEC_BRANCH] = [uuid(2), uuid(4)];
  assert.equal(await mergeWave(p, [entry(3)], carry, [out(3)], t.deps), "done");
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", `track:${SPEC_BRANCH}`, `track:${br(3)}`, `merge:${SPEC_BRANCH}<${br(3)}`, `push:${SPEC_BRANCH}`, `delete:${br(3)}`,
    `write-pr:${SPEC_BRANCH}`, `pr:create:${SPEC_BRANCH}`, "link", "state:SPEC-2:rev", "state:SPEC-3:rev", "state:SPEC-4:rev", "state:SPEC-1:rev", "response", "save:SPEC-1:true",
  ]);
  assert.equal(t.last().body, specBuilt([specRef(2), specRef(3), specRef(4)], PR_URL, ""));
  assert.deepEqual(t.w.dispatched, []);
});

test("last wave of two: the merger's checks reach the spec PR; no host git on the spec branch after a station ran on it", async () => {
  const t = merging([2, 4]);
  t.w.children = [uuid(2), uuid(4)];
  const checks = [{ command: "npm test", result: "41 passed, 0 failed" }];
  t.w.mergeAgent = async () => { t.w.trailers[SPEC_BRANCH] = [uuid(2), uuid(4)]; return { unmergedReason: "", checks }; };
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2), out(4)], t.deps), "done");
  assert.ok(t.w.agentInputs[0].prompt.includes("report them as `checks`"));
  assert.ok(t.w.prArgs[0].body.includes(`## Evidence\n\nAfter merging:\n${evidenceLines(checks)}`));
  // The merger and the PR writer share the sandbox, which keeps the spec branch checked out: the host only reads and pushes it.
  const station = t.w.calls.indexOf(`merge-agent:${SPEC_BRANCH}`);
  assert.deepEqual(t.w.calls.slice(station), [
    `merge-agent:${SPEC_BRANCH}`, `push:${SPEC_BRANCH}`, `delete:${br(2)}`, `delete:${br(4)}`, `write-pr:${SPEC_BRANCH}`, `pr:create:${SPEC_BRANCH}`, "link",
    "state:SPEC-2:rev", "state:SPEC-4:rev", "state:SPEC-1:rev", "response", "save:SPEC-1:true",
  ]);
  assert.equal(t.w.timers.size, 0);
});

test("last wave: a stop during the PR writer aborts it; no PR, the spec restored and stopped", async () => {
  const t = merging([3]);
  for (const n of [2, 4]) t.w.tickets[uuid(n)].state = IN_PROGRESS;
  t.w.trailers[SPEC_BRANCH] = [uuid(2), uuid(4)];
  t.deps.runPr = async (a) => {
    t.w.calls.push(`write-pr:${a.branch}`);
    t.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z";
    await t.w.advance(2 * MIN);
    assert.equal(a.signal.aborted, true);
    throw new Error("aborted");
  };
  assert.equal(await mergeWave(p, [entry(3)], carry, [out(3)], t.deps), "stopped");
  assert.deepEqual(t.w.calls.slice(-5), [`write-pr:${SPEC_BRANCH}`, "state:SPEC-1:todo", "undelegate:SPEC-1", "response", "save:SPEC-1:true"]);
  assert.ok(!t.w.calls.some((c) => c.startsWith("pr:")));
  assert.equal(t.w.tickets[uuid(3)].state.id, "prog"); // merged and pushed: it waits on the spec branch
});

test("stop: built tickets restored, no merge, no PR, no dispatch, delegate removed before the closing message", async () => {
  const t = merging([2, 4]);
  t.w.session.stopRequestedAt = "2026-12-01T09:59:30.000Z";
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2), out(4)], t.deps), "stopped");
  assert.deepEqual(t.w.calls, [
    "save:SPEC-1:false", "state:SPEC-2:todo", "state:SPEC-4:todo", "state:SPEC-1:todo", "undelegate:SPEC-1", "response", "save:SPEC-1:true",
  ]);

  // A stop while the merger agent runs: nothing pushed.
  const a = merging([2, 4]);
  a.w.mergeAgent = async () => {
    a.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z";
    await a.w.advance(2 * MIN);
    assert.equal(a.w.agentSignal?.aborted, true);
    throw new Error("aborted");
  };
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2), out(4)], a.deps), "stopped");
  assert.deepEqual(a.w.calls.slice(-7), [
    `merge-agent:${SPEC_BRANCH}`, "state:SPEC-2:todo", "state:SPEC-4:todo", "state:SPEC-1:todo", "undelegate:SPEC-1", "response", "save:SPEC-1:true",
  ]);
  assert.ok(!a.w.calls.some((c) => c.startsWith("push:") || c === "dispatch"));
});

test("cancelled in GitHub: no comment, merge, push or dispatch; built tickets restored before the spec; failed", async () => {
  const t = merging([2, 4]);
  assert.equal(await mergeWave(p, [entry(2), entry(3), entry(4)], carry, [out(2), out(4)], t.deps, true), "failed");
  assert.deepEqual(t.w.calls, ["save:SPEC-1:false", "state:SPEC-2:todo", "state:SPEC-4:todo", "state:SPEC-1:todo", "error", "save:SPEC-1:true"]);
  assert.equal(t.last().body, failure(FAILED.cancelled, RUN_URL, SAFE.waveNotOnSpec));
  assert.deepEqual(t.w.dispatched, []);
});

test("the spec branch cannot be pushed: built tickets restored, failed, nothing deleted or dispatched", async () => {
  const t = merging([2]);
  t.w.fail.add("push");
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], t.deps), "failed");
  assert.deepEqual(t.w.calls.slice(-5), [`push:${SPEC_BRANCH}`, "state:SPEC-2:todo", "state:SPEC-1:todo", "error", "save:SPEC-1:true"]);
  assert.equal(t.last().body, failure(FAILED.mergedPushFailed, RUN_URL, SAFE.waveNotOnSpec));
  assert.deepEqual(t.w.dispatched, []);
});

test("an error before the push: built tickets restored, one failing restore does not stop the others, failed", async () => {
  const t = merging([2]);
  t.w.fail.add("merge"); // not a conflict: git itself failed
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], t.deps), "failed");
  assert.deepEqual(t.w.calls.slice(-5), [`merge:${SPEC_BRANCH}<${br(2)}`, "state:SPEC-2:todo", "state:SPEC-1:todo", "error", "save:SPEC-1:true"]);
  assert.equal(t.last().body, failure(FAILED.runError, RUN_URL, SAFE.waveNotOnSpec));
  assert.ok(t.w.logs.includes("the run"));

  const r = merging([2, 4]);
  r.w.mergeAgent = async () => { r.w.trailers[SPEC_BRANCH] = [uuid(2), uuid(4)]; return { unmergedReason: "", checks: [] }; };
  r.w.fail.add("push");
  const setState = r.deps.linear.setState;
  r.deps.linear.setState = async (id, to) => { if (id === uuid(2)) throw new Error("x"); return setState(id, to); };
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2), out(4)], r.deps), "failed");
  assert.equal(r.w.tickets[uuid(4)].state.id, "todo");
  assert.equal(r.w.tickets[SPEC_ID].state.id, "todo");
  assert.ok(r.w.logs.includes("restoring a ticket"));
});

test("an error after the push: tickets merged on the spec branch stay In Progress, spec restored, failed", async () => {
  const t = merging([2]);
  t.w.children = [uuid(2), uuid(3)];
  t.w.fail.add("dispatch");
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], t.deps), "failed");
  assert.deepEqual(t.w.calls.slice(-7), [
    `push:${SPEC_BRANCH}`, `delete:${br(2)}`, "response", "dispatch", "state:SPEC-1:todo", "error", "save:SPEC-1:true",
  ]);
  assert.equal(t.w.tickets[uuid(2)].state.id, "prog");
  assert.equal(t.last().body, failure(FAILED.runError, RUN_URL, SAFE.waveOnSpec([specRef(2)])));
});

test("dispatch payload holds ids only", async () => {
  const t = merging([2]);
  for (const id of [SPEC_ID, uuid(2), uuid(3), uuid(4)]) Object.assign(t.w.tickets[id], { title: HOSTILE, description: HOSTILE });
  await mergeWave(p, [entry(2)], carry, [out(2)], t.deps);
  assert.deepEqual(t.w.dispatched, [next()]);
  const json = JSON.stringify(t.w.dispatched);
  for (const part of HOSTILE.split(/\s+/)) assert.ok(!json.includes(part), part);
});

test("readOutcomes: every valid outcome file; unreadable ones and a missing directory count as none", () => {
  const dir = mkdtempSync(join(tmpdir(), "outcomes-"));
  const a = { issueId: uuid(1), kind: "built", priorStateId: uuid(2) };
  const b = { issueId: uuid(3), kind: "set-aside", priorStateId: uuid(2) };
  writeFileSync(join(dir, `outcome-${a.issueId}.json`), JSON.stringify(a));
  writeFileSync(join(dir, `outcome-${b.issueId}.json`), JSON.stringify(b));
  writeFileSync(join(dir, "half.json"), '{"issueId":');
  writeFileSync(join(dir, "text.json"), JSON.stringify({ ...a, kind: HOSTILE }));
  writeFileSync(join(dir, "other.txt"), JSON.stringify(a));
  assert.deepEqual(readOutcomes(dir).sort((x, y) => x.issueId.localeCompare(y.issueId)), [a, b]);
  assert.deepEqual(readOutcomes(join(dir, "missing")), []);
});

// --- the checklist ---

const steps = (...s: [string, string][]) => s.map(([content, status]) => ({ content, status }));

test("checklist: the build step comes from the outcome files, the merge completes, and a wave's merge ends its turn", async () => {
  const t = merging([2]);
  t.w.children = [uuid(2), uuid(3)];
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], t.deps), "wave");
  assert.deepEqual(t.w.plans, [
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "completed"], ["Merge wave 1", "inProgress"], ["Pull request", "pending"]),
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "completed"], ["Merge wave 1", "completed"], ["Pull request", "pending"]),
  ]);
  assert.equal(t.last().type, "response");
});

test("checklist: nothing built cancels the build step; the last wave completes the PR and links it", async () => {
  const none = merging([]);
  await mergeWave({ ...p, spec: { ...carry, wave: 3 } }, [entry(2)], { ...carry, wave: 3 }, [out(2, "set-aside")], none.deps);
  assert.deepEqual(none.w.plans[0].slice(6), steps(["Plan wave 3", "canceled"], ["Build wave 3", "canceled"], ["Merge wave 3", "inProgress"], ["Pull request", "pending"]));

  const t = merging([3]);
  for (const n of [2, 4]) t.w.tickets[uuid(n)].state = IN_PROGRESS;
  t.w.trailers[SPEC_BRANCH] = [uuid(2), uuid(4)];
  assert.equal(await mergeWave(p, [entry(3)], carry, [out(3)], t.deps), "done");
  assert.deepEqual(t.w.plans.at(-1),
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "completed"], ["Merge wave 1", "completed"], ["Pull request", "completed"]));
  assert.deepEqual(t.w.links, [`Pull request ${PR_URL}`]);
});

test("checklist: a stop or a failure cancels every step left", async () => {
  const s = merging([2, 4]);
  s.w.session.stopRequestedAt = "2026-12-01T10:00:30.000Z";
  assert.equal(await mergeWave(p, [entry(2), entry(4)], carry, [out(2), out(4)], s.deps), "stopped");
  assert.deepEqual(s.w.plans.at(-1),
    steps(["Plan wave 1", "canceled"], ["Build wave 1", "completed"], ["Merge wave 1", "canceled"], ["Pull request", "canceled"]));

  const f = merging([2]);
  f.w.fail.add("push");
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], f.deps), "failed");
  assert.deepEqual(f.w.plans.at(-1)!.map((x) => x.status), ["canceled", "completed", "canceled", "canceled"]);
});

test("checklist: a failing checklist or milestone never changes the merge", async () => {
  const t = merging([2]);
  t.w.children = [uuid(2), uuid(3)];
  t.w.fail.add("plan");
  t.w.fail.add("response");
  assert.equal(await mergeWave(p, [entry(2)], carry, [out(2)], t.deps), "wave");
  assert.deepEqual(t.w.dispatched, [next()]);
  assert.ok(t.w.logs.includes("updating the checklist"));
  assert.ok(t.w.logs.includes("posting a milestone"));
});
