import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS } from "../../src/e2e/scenarios/index.ts";
import { decide } from "../../src/e2e/scenarios/decide.ts";
import { runSuite } from "../../src/e2e/suite.ts";
import type { Ticket } from "../../src/linear.ts";
import { REPLY_TAKEN, TAKE_ALL } from "../../src/voice.ts";
import { IDS, MAIN_CALLER, config, fakeGitHub, fakeLinear } from "./fakes.ts";

const log = (...lines: string[]) => lines.map((l) => `start\tRun\t2026-12-04T10:00:00Z ${l}`).join("\n");
const FIRST = log("creating the sandbox took 60.0s", "work took 70.0s", "switching stations took 1.0s", "work took 20.0s",
  "switching stations took 1.0s", "review took 30.0s", "switching stations took 1.0s", "pr took 10.0s", "Result: done");
const SECOND = log("Result: skipped");
const LEDGER = { id: "c2", author: "Foreman", authorId: IDS.foremanId, authorUrl: null, body: "*Decisions*\n\n- You decided: JSON. Take all my picks.", createdAt: "2026-12-04T10:05:00Z" };
const ASKED = [{ type: "elicitation", body: "You decide: the file format" }];
const TAKEN = [...ASKED, { type: "thought", body: REPLY_TAKEN }];

function world(o: { noQueued?: boolean; unrelated?: boolean; asked?: boolean; taken?: boolean; ledger?: string; second?: string; firstConcluded?: boolean } = {}) {
  const gh = fakeGitHub();
  const lin = fakeLinear();
  const view = (activities: typeof TAKEN) => ({ replies: [], activities });
  lin.state.view = o.asked === false ? view([]) : view(ASKED);
  lin.linear.delegate = async (id) => {
    lin.calls.push(`delegate ${id}`);
    gh.runs.push({ id: 9, url: "https://github.example/run/9", event: "repository_dispatch", status: "completed", conclusion: "success" });
    gh.prs.push({ number: 3, url: "https://github.example/pr/3", headRef: "eng-1-test", headSha: "sha3", author: config.appBot });
    gh.logs.set(9, FIRST);
    gh.logs.set(10, o.second ?? SECOND);
  };
  lin.linear.replyInSession = async (id, body) => {
    lin.calls.push(`reply ${id} ${body}`);
    if (o.unrelated) gh.runs.push({ id: 5, url: "https://github.example/run/5", event: "repository_dispatch", status: "completed", conclusion: "success" });
    if (!o.noQueued) gh.runs.push({ id: 10, url: "https://github.example/run/10", event: "repository_dispatch", status: "completed", conclusion: "success" });
    if (o.unrelated) gh.runs.push({ id: 12, url: "https://github.example/run/12", event: "repository_dispatch", status: "completed", conclusion: "success" });
    if (o.taken !== false) lin.state.view = view(TAKEN);
  };
  lin.linear.ticket = async () => ({ comments: o.ledger === "none" ? [] : [LEDGER] }) as unknown as Ticket;
  gh.github.runsForSha = async () => [{ id: 11, url: "https://github.example/run/11", event: "pull_request", status: "completed", conclusion: "success" }];
  const out: string[] = [];
  const deps = {
    linear: lin.linear, github: gh.github, config, scenarios: SCENARIOS,
    now: () => 0, sleep: async () => {}, print: (l: string) => out.push(l),
    onInterrupt: () => () => {}, exit: () => {},
  };
  return { gh, lin, out, deps };
}

test("SCENARIOS: decide is registered", () => {
  assert.ok(SCENARIOS.includes(decide));
});

test("decide: replies once the Foreman asks, and passes when the run took it, the reply's run skipped and the ledger has the decision", async () => {
  const w = world();
  const r = await runSuite(w.deps, { ref: "feature", only: ["decide"] });
  assert.equal(r.code, 0, w.out.join("\n"));
  assert.deepEqual(r.results[0], { name: "decide", ok: true, runUrl: "https://github.example/run/9", prUrl: "https://github.example/pr/3" });
  assert.deepEqual(w.lin.calls, ["create issue-1 [marker,repo]", "delegate issue-1", `reply issue-1 ${TAKE_ALL}`, "delete issue-1"]);
  assert.ok(w.gh.calls.includes("close #3"));
  assert.equal(w.gh.caller(), MAIN_CALLER);
});

test("decide: the ticket leaves the format to the person and says it is hard to undo", async () => {
  const w = world();
  let description = "";
  const create = w.lin.linear.createIssue;
  w.lin.linear.createIssue = (i) => { description = i.description; return create(i); };
  await runSuite(w.deps, { ref: "feature", only: ["decide"] });
  assert.match(description, /JSON/);
  assert.match(description, /decision, not yours/);
  assert.match(description, /hard to change later/);
});

test("decide: reports every failed check: no mark, no ledger decision, a reply's run that did not skip", async () => {
  const w = world({ taken: false, ledger: "none", second: log("creating the sandbox took 5.0s", "Result: done") });
  const r = await runSuite(w.deps, { ref: "feature", only: ["decide"] });
  assert.equal(r.code, 1);
  const error = r.results[0].error!;
  for (const want of [/did not post that it took the reply/, /no ledger comment/, /expected "Result: skipped"/])
    assert.match(error, want);
  assert.ok(w.lin.calls.includes("delete issue-1"));
});

test("decide: a run that ends without a question fails fast", async () => {
  const w = world({ asked: false });
  const r = await runSuite(w.deps, { ref: "feature", only: ["decide"] });
  assert.equal(r.code, 1);
  assert.match(r.results[0].error!, /ended without asking for a decision/);
  assert.ok(!w.lin.calls.some((c) => c.startsWith("reply")));
});

test("decide: the reply's run is the oldest one after the reply, not an older or a newer dispatch", async () => {
  const w = world({ unrelated: true });
  const r = await runSuite(w.deps, { ref: "feature", only: ["decide"] });
  assert.equal(r.code, 0, w.out.join("\n"));
  assert.ok(w.out.some((l) => l.includes("reply run: https://github.example/run/10")));
});

test("decide: a finished run with no run after the reply fails at once with a clear message", async () => {
  const w = world({ noQueued: true });
  const r = await runSuite(w.deps, { ref: "feature", only: ["decide"] });
  assert.equal(r.code, 1);
  assert.match(r.results[0].error!, /reply queued no run after it/);
});
