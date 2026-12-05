import type { z } from "zod";
import type { AgentInput, GitDeps, Kit } from "../foreman.ts";
import type { Ticket } from "../linear.ts";
import type { Check, resultSchema } from "../outcome.ts";
import type { PromptExtra } from "../prompt.ts";
import { FIX_TIMEOUT_MS, countWork, fix, implement, type Work } from "../stations/implement.ts";
import { MAX_REVIEWS, REVIEW_TIMEOUT_MS, review, type Finding, type ReviewEnd, type ReviewResult } from "../stations/review.ts";

export const STEP_BUDGET_MS = 330 * 60_000; // 10 minutes inside the 340-minute step timeout: it counts from Line start
export const PR_RESERVE_MS = 20 * 60_000; // kept back from the deadline for the PR station

type Result = z.infer<typeof resultSchema>;
type Done = Extract<Result, { status: "done" }>;

export type LoopDeps = {
  git: Pick<GitDeps, "lookBranch" | "exists" | "prepareBranch" | "merge" | "head" | "track" | "countCommits" | "mergeBase" | "resetBranch">;
  runImplement(a: AgentInput): Promise<Result>;
  runReview(a: AgentInput): Promise<ReviewResult>;
};

// `base` is the merge-base SHA the review and the PR range start from, or null when it was never found.
export type Built = { work: Work; review: ReviewEnd; checks: Check[]; base: string | null };

// Implement, then up to MAX_REVIEWS reviews with a fix round between each, while the deadline leaves room
// for the next station and the PR. Each re-review looks only at what the fix round added.
export async function buildAndReview(
  ticket: Ticket, kit: Kit, deps: LoopDeps, isStopped: () => Promise<boolean>,
  o: { base?: string; extra?: PromptExtra; deadline: number; now(): number },
): Promise<Built> {
  const work = await implement(ticket, kit, deps, isStopped, { base: o.base, extra: o.extra });
  if (work.error || work.stopped || work.result?.status !== "done" || work.toDeliver === 0 || !work.choice)
    return { work, review: { status: "not-run", rounds: 0, open: [], notes: [] }, checks: [], base: null };
  const branch = work.choice.branch;
  return reviewAndFix(ticket, kit, deps, isStopped, work, {
    ...o, fix: (findings, limitMs) => fix(ticket, kit, deps, { branch, findings, extra: o.extra, limitMs }),
  });
}

// The loop after the work: up to MAX_REVIEWS reviews with a fix round between each. `work` holds a finished
// done result on a branch with something to deliver. `o.fix` runs one fix round for the blocking findings.
export async function reviewAndFix(
  ticket: Ticket, kit: Kit, deps: Omit<LoopDeps, "runImplement">, isStopped: () => Promise<boolean>,
  work: Work,
  o: {
    base?: string; extra?: PromptExtra; deadline: number; now(): number;
    fix(findings: Finding[], limitMs: number): Promise<Result>;
  },
): Promise<Built> {
  const { git } = deps;
  const branch = work.choice!.branch;
  let latest = work.result as Done;
  const notes: Finding[] = [];
  let rounds = 0;
  let earlier: Finding[] = [];

  type More = Pick<ReviewEnd, "question" | "outOfTime" | "unchecked">;
  const finish = async (status: ReviewEnd["status"], open: Finding[], base: string | null, more: More = {}): Promise<Built> => {
    await countWork(git, work, o.base, kit.log);
    work.result = latest;
    return { work, review: { status, rounds, open, notes, ...more }, checks: latest.checks, base };
  };
  // Without this answer a PR could be opened against the person's wish, so it counts as an error.
  const stopped = async () => {
    try { if (await isStopped()) work.stopped = true; } catch (err) { work.error = true; kit.log("checking Linear", err); }
    return work.stopped || work.error;
  };

  let base: string, head: string;
  try {
    base = await git.mergeBase(branch, o.base ?? null);
    head = await git.head(branch);
  } catch (err) {
    kit.log("finding the review base", err);
    return finish("not-run", [], null);
  }
  let from = base;
  for (let round = 1; ; round++) {
    const gaveUp = (more: More = {}) => finish(round === 1 ? "not-run" : "open", earlier, base, more);
    if (o.now() + REVIEW_TIMEOUT_MS + PR_RESERVE_MS > o.deadline) {
      kit.log("no time for the review");
      return gaveUp({ outOfTime: true });
    }
    const found = await review(ticket, kit, deps, {
      branch, range: { base: from, head }, claims: { summary: latest.summary, checks: latest.checks }, earlier,
      extra: o.extra, limitMs: REVIEW_TIMEOUT_MS,
    });
    if (await stopped() || !found) return gaveUp();
    rounds = round;
    notes.push(...found.findings.filter((f) => !f.blocking));
    const blocking = found.findings.filter((f) => f.blocking);
    if (blocking.length === 0) return finish("approved", [], base);
    if (round === MAX_REVIEWS) return finish("open", blocking, base);
    if (o.now() + FIX_TIMEOUT_MS + REVIEW_TIMEOUT_MS + PR_RESERVE_MS > o.deadline) {
      kit.log("no time for a fix round");
      return finish("open", blocking, base, { outOfTime: true });
    }
    let fixed: Result | undefined;
    try {
      fixed = await o.fix(blocking, FIX_TIMEOUT_MS);
    } catch (err) { kit.log("the fix round", err); }
    // A stop aborts the agent, so a failed fix round may be a stop and is checked like any other.
    if (await stopped()) return finish("open", blocking, base);
    if (!fixed || fixed.status === "blocked") {
      // Commits it made before failing or asking are delivered, but nothing checked or reviewed them.
      let moved = true;
      try { moved = await git.head(branch) !== head; } catch (err) { kit.log("the fix round", err); }
      return finish("open", blocking, base, {
        ...(fixed && { question: fixed.question }), ...(moved && { unchecked: true as const }),
      });
    }
    latest = fixed; // done: its summary covers the whole branch, including why it left a finding as it was
    let next: string;
    try { next = await git.head(branch); } catch (err) { kit.log("the fix round", err); return finish("open", blocking, base); }
    if (next === head) return finish("open", blocking, base);
    from = head;
    head = next;
    earlier = blocking;
  }
}
