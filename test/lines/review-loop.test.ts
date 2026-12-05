import { test } from "node:test";
import assert from "node:assert/strict";
import { PR_RESERVE_MS, STEP_BUDGET_MS, buildAndReview, reviewAndFix, type LoopDeps } from "../../src/lines/review-loop.ts";
import { FIX_TIMEOUT_MS } from "../../src/stations/implement.ts";
import { MAX_REVIEWS, REVIEW_TIMEOUT_MS, type Finding, type ReviewResult } from "../../src/stations/review.ts";
import type { Ticket } from "../../src/linear.ts";
import type { Kit } from "../../src/foreman.ts";

const state = { id: "s", name: "Todo", type: "unstarted", position: 0 };
const ticket: Ticket = {
  id: "i1", identifier: "ENG-1", title: "Add it", description: "d", url: "u", branchName: "amy/eng-1",
  delegateId: "app", parent: null, blockers: [], state, teamStates: [state], labels: [], comments: [],
};
const BASE = "a".repeat(40);
const sha = (n: number) => String(n).repeat(40); // the branch head after n commits
const finding = (text: string, blocking = true): Finding => ({ blocking, axis: "brief", where: "src/a.ts:3", text });
const F1 = finding("Missing 404."), F2 = finding("Wrong status."), F3 = finding("Still wrong.");
const N1 = finding("Rename x.", false), N2 = finding("Comment y.", false);
const BUILT = { status: "done" as const, summary: "Built it.", checks: [{ command: "npm test", result: "4 passed" }] };
const FIXED = { status: "done" as const, summary: "Fixed it.", checks: [{ command: "npm test", result: "5 passed" }] };
const FIXED2 = { status: "done" as const, summary: "Fixed again.", checks: [] };
type Result = typeof BUILT | typeof FIXED2 | { status: "blocked"; question: string };
const LOG_STEPS = new Set([
  "running the agent", "the run", "checking Linear", "counting commits", "finding the review base",
  "running the reviewer", "the review", "the reviewer moved the branch", "running a fix round", "the fix round",
  "no time for the review", "no time for a fix round",
]);

function world(o: {
  implemented?: Result; commits?: number; reviews?: (ReviewResult | Error)[]; fixes?: (Result | Error)[];
  fixMoves?: boolean; fixMs?: number; deadline?: number; isStopped?: () => Promise<boolean>; mergeBase?: () => Promise<string>;
} = {}) {
  const calls: string[] = [], logs: string[] = [], errors: unknown[] = [], prompts: string[] = [];
  const reviews = [...o.reviews ?? [{ findings: [] }]], fixes = [...o.fixes ?? []];
  let tip = o.commits ?? 1, implemented = false;
  const clock = { t: 0 };
  const kit: Kit = {
    me: "app", messages: [],
    log: (step, err) => { logs.push(step); if (err !== undefined) errors.push(err); },
    watch: async (branch, prompt, _limit, agent) => agent({ branch, prompt, signal: new AbortController().signal }),
  };
  const deps: LoopDeps = {
    git: {
      lookBranch: () => ({ exists: false, pr: null }),
      exists: () => false,
      prepareBranch: async () => "start",
      merge: async () => true,
      track: async () => {},
      head: async () => sha(tip),
      countCommits: async () => tip,
      mergeBase: o.mergeBase ?? (async () => BASE),
      resetBranch: async () => {},
    },
    runImplement: async ({ prompt }) => {
      if (!implemented) { implemented = true; calls.push("implement"); return o.implemented ?? BUILT; }
      calls.push("fix");
      prompts.push(prompt);
      clock.t += o.fixMs ?? 0;
      const next = fixes.shift();
      if (o.fixMoves ?? !(next instanceof Error)) tip++; // a fix round that throws commits nothing unless told to
      if (next instanceof Error) throw next;
      return next ?? FIXED;
    },
    runReview: async ({ prompt }) => {
      calls.push("review");
      prompts.push(prompt);
      const next = reviews.shift() ?? { findings: [] };
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const run = () => buildAndReview(ticket, kit, deps, o.isStopped ?? (async () => false),
    { deadline: o.deadline ?? STEP_BUDGET_MS, now: () => clock.t });
  return { run, calls, logs, errors, prompts, clock };
}

test("the limits", () => {
  assert.equal(STEP_BUDGET_MS, 330 * 60_000);
  assert.equal(PR_RESERVE_MS, 20 * 60_000);
});

test("approved on the first review: one review, no fix", async () => {
  const w = world();
  const built = await w.run();
  assert.deepEqual(built.review, { status: "approved", rounds: 1, open: [], notes: [] });
  assert.deepEqual(w.calls, ["implement", "review"]);
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer"]);
  assert.equal(built.base, BASE);
  assert.deepEqual(built.checks, BUILT.checks);
  assert.equal(built.work.result, BUILT);
  assert.ok(w.prompts[0]!.includes(`git diff ${BASE}...${sha(1)}`));
  assert.ok(w.prompts[0]!.includes("Built it."));
});

test("blocking, fixed, approved: re-review gets the fix range and the earlier findings", async () => {
  const w = world({ reviews: [{ findings: [F1] }, { findings: [] }] });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "approved", rounds: 2, open: [], notes: [] });
  assert.deepEqual(w.calls, ["implement", "review", "fix", "review"]);
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer", "running a fix round", "running the reviewer"]);
  const [first, fixPrompt, second] = w.prompts;
  assert.ok(first!.includes(`git diff ${BASE}...${sha(1)}`));
  assert.ok(fixPrompt!.includes("1. [brief] `src/a.ts:3`: Missing 404."));
  assert.ok(second!.includes(`git diff ${sha(1)}...${sha(2)}`)); // only the fix round's commits
  assert.ok(second!.includes("1. [brief] `src/a.ts:3`: Missing 404.")); // earlier
  assert.ok(second!.includes("Fixed it.")); // the latest claims
  assert.equal(built.work.result, FIXED);
  assert.deepEqual(built.checks, FIXED.checks);
  assert.equal(built.base, BASE);
});

test("still blocking after 3 reviews: open with the last findings", async () => {
  const w = world({ reviews: [{ findings: [F1] }, { findings: [F2] }, { findings: [F3] }], fixes: [FIXED, FIXED2] });
  const built = await w.run();
  assert.equal(MAX_REVIEWS, 3);
  assert.deepEqual(built.review, { status: "open", rounds: 3, open: [F3], notes: [] });
  assert.deepEqual(w.calls, ["implement", "review", "fix", "review", "fix", "review"]);
  assert.ok(w.prompts[4]!.includes(`git diff ${sha(2)}...${sha(3)}`));
  assert.ok(w.prompts[4]!.includes("Wrong status.") && !w.prompts[4]!.includes("Missing 404."));
  assert.equal(built.work.result, FIXED2);
  assert.deepEqual(built.checks, []);
});

test("non-blocking findings from every round are collected in notes", async () => {
  const w = world({ reviews: [{ findings: [F1, N1] }, { findings: [N2] }] });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "approved", rounds: 2, open: [], notes: [N1, N2] });
});

test("the first review fails: not-run, no fix", async () => {
  const w = world({ reviews: [new Error("boom")] });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "not-run", rounds: 0, open: [], notes: [] });
  assert.deepEqual(w.calls, ["implement", "review"]);
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer", "the review"]);
  assert.equal(built.work.result, BUILT);
  assert.equal(built.work.error, false);
});

test("the review base can't be found: not-run, base null, logs a fixed step", async () => {
  const w = world({ mergeBase: async () => { throw new Error("boom"); } });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "not-run", rounds: 0, open: [], notes: [] });
  assert.equal(built.base, null);
  assert.deepEqual(w.calls, ["implement"]);
  assert.deepEqual(w.logs, ["running the agent", "finding the review base"]);
  assert.deepEqual(built.checks, BUILT.checks);
});

test("a re-review fails: open with the earlier findings", async () => {
  const w = world({ reviews: [{ findings: [F1, N1] }, new Error("boom")] });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [N1] });
  assert.deepEqual(w.calls, ["implement", "review", "fix", "review"]);
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer", "running a fix round", "running the reviewer", "the review"]);
  assert.equal(built.work.result, FIXED); // the fix still moved the branch
});

test("a fix round that moves nothing ends open without a re-review, keeping the implementer's reasons", async () => {
  const w = world({ reviews: [{ findings: [F1] }], fixMoves: false });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [] });
  assert.deepEqual(w.calls, ["implement", "review", "fix"]);
  assert.equal(built.work.result, FIXED); // its summary says why the code stayed as it was
  assert.deepEqual(built.checks, FIXED.checks);
});

test("the implementer is blocked in a fix round: open, with the question", async () => {
  const w = world({ reviews: [{ findings: [F1] }], fixes: [{ status: "blocked", question: "Which status?" }], fixMoves: false });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [], question: "Which status?" });
  assert.deepEqual(w.calls, ["implement", "review", "fix"]);
  assert.equal(built.work.result, BUILT);
  assert.deepEqual(built.checks, BUILT.checks);
});

test("a fix round throws: open, the work is kept, logs a fixed step", async () => {
  const w = world({ reviews: [{ findings: [F1] }], fixes: [new Error("boom")] });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [] });
  assert.deepEqual(w.calls, ["implement", "review", "fix"]);
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer", "running a fix round", "the fix round"]);
  assert.equal(w.errors.length, 1);
  assert.equal(built.work.result, BUILT);
  assert.equal(built.work.error, false);
  assert.equal(built.work.newCommits, 1);
});

test("blocked in a fix round after committing: open, with the question, marked unchecked", async () => {
  const w = world({ reviews: [{ findings: [F1] }], fixes: [{ status: "blocked", question: "Which status?" }] });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [], question: "Which status?", unchecked: true });
  assert.deepEqual(w.calls, ["implement", "review", "fix"]);
  assert.equal(built.work.result, BUILT);
  assert.equal(built.work.newCommits, 2); // the fix round's commit is still delivered
});

test("a fix round that commits and then throws: open, marked unchecked", async () => {
  const w = world({ reviews: [{ findings: [F1] }], fixes: [new Error("timeout")], fixMoves: true });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [], unchecked: true });
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer", "running a fix round", "the fix round"]);
  assert.equal(built.work.result, BUILT);
  assert.equal(built.work.newCommits, 2);
});

test("not enough time for the first review: not-run, out of time", async () => {
  const w = world({ deadline: REVIEW_TIMEOUT_MS + PR_RESERVE_MS - 1 });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "not-run", rounds: 0, open: [], notes: [], outOfTime: true });
  assert.deepEqual(w.calls, ["implement"]);
  assert.deepEqual(w.logs, ["running the agent", "no time for the review"]);
  assert.equal(built.base, BASE); // found, so the PR range still has a base
  assert.equal(built.work.result, BUILT);
});

test("not enough time for a fix round: open after the review", async () => {
  const w = world({ reviews: [{ findings: [F1] }], deadline: FIX_TIMEOUT_MS + REVIEW_TIMEOUT_MS + PR_RESERVE_MS - 1 });
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [], outOfTime: true });
  assert.deepEqual(w.calls, ["implement", "review"]);
  assert.deepEqual(w.logs, ["running the agent", "running the reviewer", "no time for a fix round"]);
});

test("not enough time for a re-review: open with the earlier findings", async () => {
  const w = world({ reviews: [{ findings: [F1] }], fixMs: STEP_BUDGET_MS - REVIEW_TIMEOUT_MS }); // the fix round runs long
  const built = await w.run();
  assert.deepEqual(built.review, { status: "open", rounds: 1, open: [F1], notes: [], outOfTime: true });
  assert.equal(w.logs.at(-1), "no time for the review");
  assert.deepEqual(w.calls, ["implement", "review", "fix"]);
  assert.equal(built.work.result, FIXED);
});

for (const when of ["after a review", "after a fix round"] as const)
  for (const how of ["stops", "throws"] as const)
    test(`a stop ${when} (${how}): no more stations`, async () => {
      let asked = 0;
      const stopAt = when === "after a review" ? 2 : 3; // the first ask is implement's own
      const w = world({
        reviews: [{ findings: [F1] }],
        isStopped: async () => {
          if (++asked < stopAt) return false;
          if (how === "throws") throw new Error("boom");
          return true;
        },
      });
      const built = await w.run();
      assert.deepEqual(w.calls, when === "after a review" ? ["implement", "review"] : ["implement", "review", "fix"]);
      assert.equal(built.work.stopped, how === "stops");
      assert.equal(built.work.error, how === "throws");
      assert.equal(built.review.status, when === "after a review" ? "not-run" : "open");
      if (how === "throws") assert.equal(w.logs.at(-1), "checking Linear");
    });

test("a fix round that throws because of a stop still sees the stop", async () => {
  let asked = 0;
  const w = world({ reviews: [{ findings: [F1] }], fixes: [new Error("aborted")], isStopped: async () => ++asked >= 3 });
  const built = await w.run();
  assert.equal(built.work.stopped, true);
  assert.deepEqual(w.calls, ["implement", "review", "fix"]);
});

for (const [name, o] of [
  ["blocked", { implemented: { status: "blocked" as const, question: "Which?" } }],
  ["no commits", { commits: 0 }],
] as const) test(`implement ${name}: no review at all`, async () => {
  const w = world(o);
  const built = await w.run();
  assert.deepEqual(built.review, { status: "not-run", rounds: 0, open: [], notes: [] });
  assert.deepEqual(built.checks, []);
  assert.equal(built.base, null);
  assert.deepEqual(w.calls, ["implement"]);
  assert.deepEqual(w.logs, ["running the agent"]);
});

test("counts are recomputed after fix rounds", async () => {
  const w = world({ reviews: [{ findings: [F1] }, { findings: [F2] }, { findings: [] }] });
  const built = await w.run();
  assert.equal(built.review.status, "approved");
  assert.equal(built.work.newCommits, 3); // implement's one plus two fix rounds
  assert.equal(built.work.toDeliver, 3);
});

test("no finding text reaches the logs", async () => {
  let asked = 0;
  const secret = (s: string, blocking = true) => finding(`SECRET ${s}`, blocking);
  for (const o of [
    { reviews: [{ findings: [secret("a"), secret("b", false)] }, new Error("SECRET e")] },
    { reviews: [{ findings: [secret("a")] }], fixes: [new Error("SECRET f")] },
    { reviews: [{ findings: [secret("a")] }], fixes: [{ status: "blocked" as const, question: "SECRET q" }] },
    { reviews: [{ findings: [secret("a")] }, { findings: [secret("b")] }, { findings: [secret("c")] }] },
    { reviews: [{ findings: [secret("a")] }], isStopped: async () => { if (++asked > 1) throw new Error("SECRET s"); return false; } },
  ]) {
    const w = world(o);
    await w.run();
    for (const step of w.logs) assert.ok(LOG_STEPS.has(step), step);
  }
});

test("reviewAndFix calls o.fix with the blocking findings and FIX_TIMEOUT_MS, then re-reviews the fix's commits", async () => {
  const work = {
    choice: { branch: "amy/eng-1" }, result: BUILT, newCommits: 1, toDeliver: 1, error: false, stopped: false,
  } as unknown as Parameters<typeof reviewAndFix>[4];
  let tip = 1;
  const prompts: string[] = [], fixes: { findings: Finding[]; limitMs: number }[] = [];
  const reviews: ReviewResult[] = [{ findings: [F1, N1] }, { findings: [] }];
  const kit: Kit = {
    me: "app", messages: [], log: () => {},
    watch: async (branch, prompt, _limit, agent) => agent({ branch, prompt, signal: new AbortController().signal }),
  };
  const deps: Omit<LoopDeps, "runImplement"> = {
    git: {
      lookBranch: () => ({ exists: false, pr: null }), exists: () => false, prepareBranch: async () => "start",
      merge: async () => true, track: async () => {}, head: async () => sha(tip), countCommits: async () => tip,
      mergeBase: async () => BASE, resetBranch: async () => {},
    },
    runReview: async ({ prompt }) => { prompts.push(prompt); return reviews.shift()!; },
  };
  const built = await reviewAndFix(ticket, kit, deps, async () => false, work, {
    deadline: STEP_BUDGET_MS, now: () => 0,
    fix: async (findings, limitMs) => { fixes.push({ findings, limitMs }); tip++; return FIXED; },
  });
  assert.deepEqual(fixes, [{ findings: [F1], limitMs: FIX_TIMEOUT_MS }]);
  assert.ok(prompts[1]!.includes(`git diff ${sha(1)}...${sha(2)}`));
  assert.deepEqual(built.review, { status: "approved", rounds: 2, open: [], notes: [N1] });
  assert.equal(built.work.result, FIXED);
});
