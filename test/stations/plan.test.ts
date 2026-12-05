import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAN_BRANCH, PLAN_TIMEOUT_MS, plan } from "../../src/stations/plan.ts";
import { TRIAGE_HEADER } from "../../src/stations/triage.ts";
import type { Child, Ticket } from "../../src/linear.ts";

const state = { id: "todo", name: "Todo", type: "unstarted", position: 1 };
const makeTicket = (n: number, comments: Ticket["comments"] = [], labels: Ticket["labels"] = []): Ticket => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  identifier: `SPEC-${n}`,
  title: `Ticket ${n}`,
  description: `Body ${n}`,
  url: "u",
  branchName: `amy/spec-${n}`,
  delegateId: null,
  parent: null,
  blockers: [],
  state,
  teamStates: [state],
  labels,
  comments,
});
const makeChild = (t: Ticket, sortOrder: number): Child => ({
  id: t.id, identifier: t.identifier, url: t.url, title: t.title, branchName: t.branchName,
  state: t.state, teamStates: t.teamStates, sortOrder, blockers: [],
});

test("plan station: prepares throwaway branch from specBranch, filters held-back tickets, and keeps at least one", async () => {
  const spec = makeTicket(1);
  const t2 = makeTicket(2, [{ id: "c1", author: "f", authorId: "me", authorUrl: null, body: `${TRIAGE_HEADER}\n\n## Agent Brief\nReady.`, createdAt: "2026-12-01T00:00:00Z" }]);
  const t3 = makeTicket(3);
  const children = [makeChild(t2, 0), makeChild(t3, 1)];

  const prepared: { branch: string; base?: string }[] = [];
  const logs: string[] = [];
  let watchedPrompt = "";
  let watchedTimeout = 0;

  const res = await plan(
    spec,
    children,
    [t2, t3],
    {
      me: "me",
      log: (s) => logs.push(s),
      watch: async (branch, prompt, limitMs, agent) => {
        assert.equal(branch, PLAN_BRANCH);
        watchedPrompt = prompt;
        watchedTimeout = limitMs;
        return agent({ branch, prompt, signal: new AbortController().signal });
      },
    },
    {
      git: { prepareBranch: async (c, base) => { prepared.push({ branch: c.branch, base }); return "sha"; } },
      runPlan: async () => ({ notes: "Share FooType.", holdBack: [{ identifier: "SPEC-3", reason: "touches same file" }] }),
    },
    "amy/spec-1",
  );

  assert.deepEqual(prepared, [{ branch: PLAN_BRANCH, base: "amy/spec-1" }]);
  assert.deepEqual(logs, ["running the planner"]);
  assert.equal(watchedTimeout, PLAN_TIMEOUT_MS);
  assert.ok(watchedPrompt.includes("--- SPEC-2\n") && watchedPrompt.includes("--- SPEC-3 (not triaged yet)\n"));
  assert.deepEqual(res.wave.map((c) => c.identifier), ["SPEC-2"]);
  assert.equal(res.notes, "Share FooType.");

  // Holding back every ticket keeps the first candidate so the wave still makes progress.
  const allHeld = await plan(
    spec,
    children,
    [t2, t3],
    { me: "me", log: () => {}, watch: async (b, p, _l, agent) => agent({ branch: b, prompt: p, signal: new AbortController().signal }) },
    {
      git: { prepareBranch: async () => "sha" },
      runPlan: async () => ({
        notes: "Hold all.",
        holdBack: [{ identifier: "SPEC-2", reason: "a" }, { identifier: "SPEC-3", reason: "b" }],
      }),
    },
    "amy/spec-1",
  );
  assert.deepEqual(allHeld.wave.map((c) => c.identifier), ["SPEC-2"]);
});
