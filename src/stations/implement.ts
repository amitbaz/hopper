import type { z } from "zod";
import type { AgentInput, GitDeps, Kit } from "../foreman.ts";
import type { Ticket } from "../linear.ts";
import { chooseBranch, type resultSchema } from "../outcome.ts";
import { buildPrompt, type PromptExtra } from "../prompt.ts";
import type { Finding } from "./review.ts";

export const IMPLEMENT_MODEL = "claude-opus-5-5";
export const IMPLEMENT_TIMEOUT_MS = 120 * 60_000;
export const FIX_TIMEOUT_MS = 45 * 60_000;

export type Work = {
  choice?: ReturnType<typeof chooseBranch>;
  result?: z.infer<typeof resultSchema>;
  start?: string; // the branch head before the agent's own work
  newCommits: number; // added by this run
  toDeliver: number; // what a PR would carry
  error: boolean;
  stopped: boolean;
};

// The implement station: picks the ticket's branch, runs the agent on it and counts what it added.
// Pushing and the PR belong to the run, since later stations may work on the same branch first.
// With `base`, a spec's branch: the ticket branch is cut from it, or brought up to date with it, and
// what the branch adds over it is what is delivered.
export async function implement(
  ticket: Ticket, kit: Kit,
  deps: { git: Pick<GitDeps, "lookBranch" | "exists" | "prepareBranch" | "merge" | "head" | "track" | "countCommits">; runImplement(a: AgentInput): Promise<z.infer<typeof resultSchema>> },
  isStopped: () => Promise<boolean>,
  opts: { base?: string; extra?: PromptExtra } = {},
): Promise<Work> {
  const { git } = deps;
  const { base } = opts;
  const work: Work = { newCommits: 0, toDeliver: 0, error: false, stopped: false };
  let start: string | undefined;
  try {
    const branch = ticket.branchName;
    work.choice = base === undefined ? chooseBranch(branch, git.lookBranch)
      : { branch, continueFrom: git.exists(branch), openPr: null };
    start = await git.prepareBranch(work.choice, base);
    let mergeFirst: string | undefined;
    if (base !== undefined && work.choice.continueFrom) {
      // The factory's own merge is not the agent's work, so new commits count from after it.
      if (await git.merge(branch, `refs/remotes/origin/${base}`, `Merge ${base} into ${branch}`)) start = await git.head(branch);
      else {
        // A conflict is left to the agent, with the spec branch available locally to merge.
        await git.track(base);
        mergeFirst = base;
      }
    }
    kit.log("running the agent");
    work.result = await kit.watch(branch,
      buildPrompt("implement", ticket, kit.messages, kit.me, { ...opts.extra, mergeFirst }), IMPLEMENT_TIMEOUT_MS, deps.runImplement);
  } catch (err) {
    work.error = true;
    kit.log("the run", err);
  }
  if (start === undefined || !work.choice) return work;
  // Without this answer a PR could be opened against the person's wish, so it counts as an error.
  try { if (await isStopped()) work.stopped = true; } catch (err) { work.error = true; kit.log("checking Linear", err); }
  work.start = start;
  await countWork(git, work, base, kit.log);
  return work;
}

// What the agent added since `work.start`, and what a PR would carry; counting that throws sets `error` and logs.
export async function countWork(
  git: Pick<GitDeps, "countCommits">, work: Pick<Work, "start" | "choice" | "newCommits" | "toDeliver" | "error">,
  base: string | undefined, log: Kit["log"],
): Promise<void> {
  if (work.start === undefined || !work.choice) return;
  try {
    work.toDeliver = work.newCommits = await git.countCommits(work.start, work.choice.branch);
    if (base !== undefined) work.toDeliver = await git.countCommits(`refs/remotes/origin/${base}`, work.choice.branch);
    // Work an earlier run pushed without a PR is still to be delivered.
    else if (work.choice.continueFrom && work.choice.openPr === null)
      work.toDeliver = await git.countCommits(null, work.choice.branch);
  } catch (err) { work.error = true; log("counting commits", err); }
}

// A fix round: the implementer on the branch again, with the findings to fix. The caller logs a failure.
export async function fix(
  ticket: Ticket, kit: Kit,
  deps: { runImplement(a: AgentInput): Promise<z.infer<typeof resultSchema>> },
  o: { branch: string; findings: Finding[]; extra?: PromptExtra; limitMs: number },
): Promise<z.infer<typeof resultSchema>> {
  kit.log("running a fix round");
  return kit.watch(o.branch, buildPrompt("implement", ticket, kit.messages, kit.me, { ...o.extra, findings: o.findings }), o.limitMs, deps.runImplement);
}
