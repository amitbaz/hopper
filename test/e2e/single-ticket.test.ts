import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS } from "../../src/e2e/scenarios/index.ts";
import { onTicketBranch, singleTicket } from "../../src/e2e/scenarios/single-ticket.ts";
import { runSuite } from "../../src/e2e/suite.ts";
import type { Ticket } from "../../src/linear.ts";
import { IDS, MAIN_CALLER, config, fakeGitHub, fakeLinear } from "./fakes.ts";

const STATES = [
  { id: "todo", name: "Todo", type: "unstarted", position: 0 },
  { id: "prog", name: "In Progress", type: "started", position: 1 },
  { id: "review", name: "In Review", type: "started", position: 2 },
];
const NOTE = { id: "c1", author: "Foreman", authorId: IDS.foremanId, authorUrl: null, body: "*Triage note*\n\n## Agent Brief\n\nDo it.", createdAt: "2026-12-04T10:00:00Z" };
const REPLY = { authorId: IDS.foremanId, body: "PR ready: one file added." };
const GOOD_LOG = ["creating the sandbox took 60.0s", "work took 70.0s", "switching stations took 1.0s", "review took 30.0s", "switching stations took 1.0s", "pr took 10.0s", "Result: done"]
  .map((l) => `start\tRun\t2026-12-04T10:00:00Z ${l}`).join("\n");

function world(o: { author?: string; ci?: string; log?: string; state?: string; comments?: unknown[]; replies?: typeof REPLY[] } = {}) {
  const gh = fakeGitHub();
  const lin = fakeLinear();
  lin.linear.delegate = async (id) => {
    lin.calls.push(`delegate ${id}`);
    gh.runs.push({ id: 9, url: "https://github.example/run/9", event: "repository_dispatch", status: "completed", conclusion: "success" });
    gh.prs.push({ number: 3, url: "https://github.example/pr/3", headRef: "eng-1-test", headSha: "sha3", author: o.author ?? config.appBot });
    gh.logs.set(9, o.log ?? GOOD_LOG);
    for (const b of ["eng-1-test", "eng-1-test-2", "eng-1-testing"]) gh.branches.add(b);
  };
  lin.linear.ticket = async () => ({
    state: STATES.find((s) => s.id === (o.state ?? "review"))!, teamStates: STATES, comments: o.comments ?? [],
  }) as unknown as Ticket;
  lin.state.view = { replies: o.replies ?? [REPLY], activities: [] };
  gh.github.runsForSha = async () => [{ id: 10, url: "https://github.example/run/10", event: "pull_request", status: "completed", conclusion: o.ci ?? "success" }];
  const out: string[] = [];
  const deps = {
    linear: lin.linear, github: gh.github, config, scenarios: SCENARIOS,
    now: () => 0, sleep: async () => {}, print: (l: string) => out.push(l),
    onInterrupt: () => () => {}, exit: () => {},
  };
  return { gh, lin, out, deps };
}

test("SCENARIOS: names are unique and single-ticket is there", () => {
  const names = SCENARIOS.map((s) => s.name);
  assert.deepEqual([...new Set(names)], names);
  assert.ok(SCENARIOS.includes(singleTicket));
});

test("onTicketBranch: the ticket's branch or a numbered retry of it, nothing else", () => {
  assert.equal(onTicketBranch("eng-1-test", "eng-1-test"), true);
  assert.equal(onTicketBranch("eng-1-test-2", "eng-1-test"), true);
  assert.equal(onTicketBranch("eng-1-test-x", "eng-1-test"), false);
  assert.equal(onTicketBranch("eng-1-testing", "eng-1-test"), false);
});

test("onTicketBranch: Linear prefixes the branch name per viewer, so the Foreman's prefix differs from the suite's", () => {
  assert.equal(onTicketBranch("hopper/eng-1-test", "someone/eng-1-test"), true);
  assert.equal(onTicketBranch("hopper/eng-1-test-2", "someone/eng-1-test"), true);
  assert.equal(onTicketBranch("eng-1-test", "someone/eng-1-test"), true);
  assert.equal(onTicketBranch("hopper/eng-1-testing", "someone/eng-1-test"), false);
  assert.equal(onTicketBranch("hopper/eng-12-test", "someone/eng-1-test"), false);
});

test("single-ticket: passes on a marked, delegated ticket that ends In Review with no triage note, one reply in the thread, and the App's PR and green CI", async () => {
  const w = world();
  const r = await runSuite(w.deps, { ref: "feature", only: ["single-ticket"] });
  assert.equal(r.code, 0, w.out.join("\n"));
  assert.deepEqual(r.results[0], { name: "single-ticket", ok: true, runUrl: "https://github.example/run/9", prUrl: "https://github.example/pr/3" });
  assert.deepEqual(w.lin.calls, ["create issue-1 [marker,repo]", "delegate issue-1", "delete issue-1"]);
  assert.ok(w.gh.calls.includes("close #3"));
  assert.ok(w.gh.calls.includes("delete branch eng-1-test"));
  assert.ok(w.gh.calls.includes("delete branch eng-1-test-2")); // a retry branch with no PR
  assert.ok(!w.gh.calls.includes("delete branch eng-1-testing")); // another ticket's
  assert.equal(w.gh.caller(), MAIN_CALLER);
});

test("single-ticket: reports every failed check, and still cleans up", async () => {
  const w = world({ author: "github-actions[bot]", ci: "action_required", state: "prog", comments: [NOTE], replies: [REPLY, REPLY, { authorId: "someone", body: "hi" }], log: GOOD_LOG + "\ncreating the sandbox took 9.0s" });
  const r = await runSuite(w.deps, { ref: "feature", only: ["single-ticket"] });
  assert.equal(r.code, 1);
  const error = r.results[0].error!;
  for (const want of [/not In Review/, /triage note comment/, /expected one Foreman reply .* found 2/, /PR author is github-actions\[bot\]/, /waited for approval/, /expected 1 .* found 2/])
    assert.match(error, want);
  assert.ok(w.lin.calls.includes("delete issue-1"));
  assert.ok(w.gh.calls.includes("close #3"));
  assert.equal(w.gh.caller(), MAIN_CALLER);
});
