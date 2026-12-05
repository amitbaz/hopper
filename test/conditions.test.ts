import { test } from "node:test";
import assert from "node:assert/strict";
import { MISSING } from "../src/voice.ts";
import { checkConditions, sameRepo, type Checkable, type Label } from "../src/conditions.ts";
import type { State } from "../src/linear.ts";

const TODO: State = { id: "todo", name: "Todo", type: "unstarted", position: 1 };
const IN_PROGRESS: State = { id: "prog", name: "In Progress", type: "started", position: 2 };
const IN_REVIEW: State = { id: "rev", name: "In Review", type: "started", position: 3 };
const QA: State = { id: "qa", name: "QA", type: "started", position: 4 };
const TEAM = [TODO, IN_PROGRESS, IN_REVIEW, QA];
const ready: Checkable = {
  delegateId: "app", state: TODO, teamStates: TEAM, parent: null, blockers: [],
  labels: [{ name: "repo:acme/app", parent: null }],
};
// A state of the given type that is not In Review.
const inType = (type: string): Pick<Checkable, "state"> => ({ state: { id: type, name: type, type, position: 0 } });
const withRepo = (...labels: Label[]) => ({ ...ready, labels });

test("ready ticket passes", () =>
  assert.deepEqual(checkConditions(ready, "app"), { ok: true, repo: "acme/app" }));
for (const l of [{ name: "acme/app", parent: "repo" }, { name: "app", parent: "repo:acme" }])
  test(`grouped label ${l.parent} > ${l.name}`, () =>
    assert.deepEqual(checkConditions(withRepo(l), "app"), { ok: true, repo: "acme/app" }));
for (const stateType of ["triage", "backlog", "unstarted"])
  test(`state type ${stateType} is accepted`, () =>
    assert.equal(checkConditions({ ...ready, ...inType(stateType) }, "app").ok, true));
for (const stateType of ["completed", "canceled"])
  test(`state type ${stateType} is refused`, () => {
    const c = checkConditions({ ...ready, ...inType(stateType) }, "app");
    assert.ok(!c.ok && c.missing.includes(MISSING.state));
  });
test("each unmet condition is named", () => {
  const c = checkConditions({ ...ready, delegateId: null, state: IN_PROGRESS, labels: [] }, "app");
  assert.equal(c.ok, false);
  assert.equal(c.ok === false && c.missing.length, 3);
});
test("delegated and In Progress: says a run may be going, not just to move the ticket", () =>
  assert.deepEqual(checkConditions({ ...ready, state: IN_PROGRESS }, "app"), { ok: false, missing: [MISSING.started] }));
test("delegated and in a custom started state: the started refusal", () =>
  assert.deepEqual(checkConditions({ ...ready, state: QA }, "app"), { ok: false, missing: [MISSING.started] }));
test("delegated and In Review: a finished run left it there, so a new run starts", () =>
  assert.deepEqual(checkConditions({ ...ready, state: IN_REVIEW }, "app"), { ok: true, repo: "acme/app" }));
test("In Review matches the name in any case", () => {
  const review = { ...IN_REVIEW, name: "IN REVIEW" };
  assert.equal(checkConditions({ ...ready, state: review, teamStates: [TODO, IN_PROGRESS, review] }, "app").ok, true);
});
test("In Review, not delegated: asks only for the delegate", () =>
  assert.deepEqual(checkConditions({ ...ready, state: IN_REVIEW, delegateId: null }, "app"), { ok: false, missing: [MISSING.delegate] }));
test("a team without In Review: every started state is refused", () => {
  const review = { ...IN_REVIEW, name: "Reviewing" };
  assert.deepEqual(checkConditions({ ...ready, state: review, teamStates: [TODO, IN_PROGRESS, review] }, "app"),
    { ok: false, missing: [MISSING.started] });
});
test("In Review as the team's first started state is where runs work, so it is refused", () =>
  assert.deepEqual(checkConditions({ ...ready, state: IN_REVIEW, teamStates: [TODO, IN_REVIEW] }, "app"),
    { ok: false, missing: [MISSING.started] }));
for (const other of [{ state: { ...TODO, id: "done", type: "completed" } }, { state: IN_PROGRESS, delegateId: "someone" }])
  test(`${JSON.stringify(other)}: the plain state sentence`, () => {
    const c = checkConditions({ ...ready, ...other }, "app");
    assert.ok(!c.ok && c.missing.includes(MISSING.state));
  });
test("two repo labels are unmet", () =>
  assert.equal(checkConditions(withRepo({ name: "repo:a/b", parent: null }, { name: "repo:c/d", parent: null }), "app").ok, false));
for (const name of ["repo:acme", "repo:../x", "repo:a/b/c", "repo:a/b?x=1", "repo:a/.."])
  test(`malformed ${name} is unmet`, () =>
    assert.equal(checkConditions(withRepo({ name, parent: null }), "app").ok, false));
test("a parent of repo:acme and a child of .. is unmet", () =>
  assert.equal(checkConditions(withRepo({ name: "..", parent: "repo:acme" }), "app").ok, false));
test("a trailing newline in the label is unmet", () =>
  assert.equal(checkConditions(withRepo({ name: "repo:a/b\n", parent: null }), "app").ok, false));
test("repo comparison ignores case", () => assert.ok(sameRepo("Acme/App", "acme/app")));

const parent = (over: Partial<NonNullable<Checkable["parent"]>> = {}) =>
  ({ id: "p", identifier: "ABC-1", url: SPEC_URL, delegateId: null, stateType: "unstarted", ...over });
const SPEC_URL = "https://linear.app/x/issue/ABC-1";
const BLOCKER_URL = "https://linear.app/x/issue/ABC-2";
test("no parent: an open blocker is ignored", () =>
  assert.equal(checkConditions({ ...ready, blockers: [{ id: "b", identifier: "ABC-2", url: BLOCKER_URL, stateType: "unstarted" }] }, "app").ok, true));
test("parent with an open blocker names only the open one", () =>
  assert.deepEqual(checkConditions({
    ...ready, parent: parent(),
    blockers: [{ id: "b", identifier: "ABC-2", url: BLOCKER_URL, stateType: "unstarted" }, { id: "c", identifier: "ABC-3", url: "", stateType: "completed" }],
  }, "app"), { ok: false, missing: [MISSING.blockers([{ identifier: "ABC-2", url: BLOCKER_URL }], { identifier: "ABC-1", url: SPEC_URL })] }));
test("an open blocker's missing item carries the blocker's url and the spec's url", () => {
  const c = checkConditions({ ...ready, parent: parent(), blockers: [{ id: "b", identifier: "ABC-2", url: BLOCKER_URL, stateType: "unstarted" }] }, "app");
  assert.ok(!c.ok && c.missing[0].includes(BLOCKER_URL) && c.missing[0].includes(SPEC_URL));
});
test("parent with only finished blockers passes", () =>
  assert.equal(checkConditions({
    ...ready, parent: parent(),
    blockers: [{ id: "c", identifier: "ABC-3", url: "", stateType: "completed" }, { id: "d", identifier: "ABC-4", url: "", stateType: "canceled" }],
  }, "app").ok, true));
test("a spec being built by the app also builds this ticket", () =>
  assert.deepEqual(checkConditions({
    ...ready, parent: parent({ delegateId: "app", stateType: "started" }),
    blockers: [{ id: "b", identifier: "ABC-2", url: BLOCKER_URL, stateType: "unstarted" }],
  }, "app"), { ok: false, missing: [MISSING.specBusy({ identifier: "ABC-1", url: SPEC_URL })] }));
test("In Review in a spec the app is building: still busy", () =>
  assert.deepEqual(checkConditions({ ...ready, state: IN_REVIEW, parent: parent({ delegateId: "app", stateType: "started" }) }, "app"),
    { ok: false, missing: [MISSING.specBusy({ identifier: "ABC-1", url: SPEC_URL })] }));
test("a started spec delegated to someone else does not trigger it", () =>
  assert.equal(checkConditions({ ...ready, parent: parent({ delegateId: "someone", stateType: "started" }) }, "app").ok, true));
