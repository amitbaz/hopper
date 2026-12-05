// The start role: a delegated issue with open sub-issues is a spec. This job brings the spec
// branch up to date, picks the next wave of tickets and hands their ids to the build jobs.
import type { z } from "zod";
import { checkConditions, forRepo, sameRepo } from "../../conditions.ts";
import { sessionStopped, type AgentInput, type Linear, type Payload, type RunState, type SpecCarry } from "../../foreman.ts";
import { pickStates, type Child } from "../../linear.ts";
import { chooseBranch, type resultSchema } from "../../outcome.ts";
import { merge, type MergeResult } from "../../stations/merge.ts";
import { plan, type PlanResult } from "../../stations/plan.ts";
import type { TriageResult } from "../../stations/triage.ts";
import { FAILED, LINK, SAFE, SPEC_PLAN, SPEC_STARTED, building, specAlreadyMerged } from "../../voice.ts";
import { createWatch } from "../../watch.ts";
import type { ShipTicketDeps } from "../ship-ticket.ts";
import { specChecklist } from "./checklist.ts";
import { finishSpec, type Finish } from "./finish.ts";
import { planWave } from "./graph.ts";
import { latestOutcome, notesComment } from "./text.ts";

// Ids only: these travel through job outputs, which the public log can show.
export type WaveEntry = { issueId: string; identifier: string; notesCommentId: string | null };
export type SpecWaveResult =
  | { mode: "wave"; wave: WaveEntry[]; spec: SpecCarry }
  | { mode: "ended"; result: "done" | "stuck" | "stopped" | "failed" | "skipped" };

// A spec's tickets keep the triage and implement stations.
export type ShipSpecDeps = ShipTicketDeps & {
  runTriage(a: AgentInput): Promise<TriageResult>;
  runImplement(a: AgentInput): Promise<z.infer<typeof resultSchema>>;
  runPlan(a: AgentInput): Promise<PlanResult>;
  runMerge(a: AgentInput): Promise<MergeResult>;
  defaultBranch: string;
};

const finished = (type: string) => type === "completed" || type === "canceled";

// A started ticket this spec built but has not merged is the spec's own, not busy elsewhere.
export async function oursOf(children: Child[], merged: Set<string>, me: string, linear: Pick<Linear, "getTicket">) {
  const ours = new Set<string>();
  for (const c of children) {
    if (c.state.type === "started" && !merged.has(c.id)
      && latestOutcome((await linear.getTicket(c.id)).comments, me)?.kind === "built") ours.add(c.id);
  }
  return ours;
}

export async function startSpecWave(
  payload: Payload, deps: ShipSpecDeps, preloadedChildren?: Child[],
): Promise<SpecWaveResult> {
  const { linear, git, progress } = deps;
  const { issueId, sessionId, requestedAt } = payload;
  const [me, spec, children, session] = await Promise.all([
    linear.appUserId(), linear.getTicket(issueId), preloadedChildren ?? linear.getChildren(issueId), linear.getSession(sessionId),
  ]);
  const open = children.some((c) => !finished(c.state.type));

  const { inProgress } = pickStates(spec.teamStates);
  const carry: SpecCarry = payload.spec ?? { priorStateId: spec.state.id, setAside: [] };
  const state: RunState = {
    issueId, sessionId, todoStateId: carry.priorStateId, inProgressStateId: inProgress?.id ?? null, reported: false,
  };
  // Linear's name until the branch is chosen; only a finished PR reads it.
  let choice: ReturnType<typeof chooseBranch> = { branch: spec.branchName, continueFrom: false, openPr: null };
  // Called only once the watch below exists. No merger here reports checks for the PR: this job merges no ticket.
  const ended = async (f: Finish): Promise<SpecWaveResult> => ({ mode: "ended", result: await finishSpec(f, {
    spec, specBranch: choice.branch, choice, carry, me, state, requestedAt,
    watch: watch.watch, mergeChecks: [], stopped: async () => watch.wasStopped() || await isStopped(),
  }, deps) });
  // The push is this job's only write to GitHub. After it, a failure can't tell what the branch holds, so it says nothing.
  let pushed = false;
  const failed = (reason: string) => ended({ kind: "failed", reason, note: pushed ? "" : SAFE.specBranchUntouched });
  // Public log: fixed text only, nothing from the spec.
  const skip = (why: string): SpecWaveResult => { deps.log(`skipped: ${why}`); return { mode: "ended", result: "skipped" }; };

  // A fresh request is checked first, so an issue it does not apply to keeps its delegate and hears nothing.
  // A continuation applies while the spec is In Progress and its repo label names this repo; from then on
  // it always ends with a message.
  if (!payload.spec) {
    const check = checkConditions(spec, me);
    if (!check.ok) return skip("the ticket does not meet the start conditions");
    if (!sameRepo(check.repo, deps.repo)) return skip("the repo label names another repository");
    if (await linear.leftStartedAfter(issueId, requestedAt)) return skip("this request is older than the last run's end");
  } else if (!inProgress || spec.state.id !== inProgress.id) {
    return skip("the spec is not In Progress");
  } else if (!forRepo(spec.labels, deps.repo)) {
    return skip("the repo label names another repository");
  }

  // Where the spec should be; anywhere else means a person moved it.
  let expected = spec.state.id;
  const isStopped = async () => {
    const [t, s] = await Promise.all([linear.getTicket(issueId), linear.getSession(sessionId)]);
    return t.delegateId !== me || t.state.id !== expected || sessionStopped(s, requestedAt);
  };
  const watch = createWatch({ progress, isStopped, now: deps.now, every: deps.every, log: deps.log });
  const bestEffort = async (step: string, write: Promise<unknown>) => {
    try { await write; } catch (err) { deps.log(step, err); }
  };

  // Before anything can move the spec, so cleanup can restore it.
  deps.state.write(state);
  try {
    if (spec.delegateId !== me || sessionStopped(session, requestedAt)) return await ended({ kind: "stopped" });
    choice = chooseBranch(spec.branchName, git.lookBranch);
    // A ref update only: the spec branch as origin holds it.
    await git.prepareBranch(choice);
    const merged = new Set(await git.trailers(choice.branch));
    // Every ticket closed during the run: what merged is the spec's result.
    if (!open) {
      return await (children.some((c) => merged.has(c.id)) ? ended({ kind: "done" }) : failed(FAILED.noOpenTickets));
    }
    // The default-branch sync merges no ticket, so the wave can be planned before it.
    const graph = planWave(children, { merged, setAside: new Set(carry.setAside), ours: await oursOf(children, merged, me, linear) });
    // Before the sync, so a finished spec gets no merge, push or agent.
    if (!payload.spec && graph.done && choice.openPr !== null) {
      await linear.postActivity(sessionId, {
        type: "response", body: specAlreadyMerged(`https://github.com/${deps.repo}/pull/${choice.openPr}`),
      });
      return { mode: "ended", result: "done" };
    }
    // A blocker finished outside the spec, or a ticket shipped alone, must be there before its dependents are built.
    if (choice.continueFrom) {
      const main = `refs/remotes/origin/${deps.defaultBranch}`;
      if (!(await git.merge(choice.branch, main, `Merge ${deps.defaultBranch} into ${choice.branch}`))) {
        try {
          await merge([{ branch: `origin/${deps.defaultBranch}` }], choice.branch, { log: deps.log, watch: watch.watch }, deps);
        } catch (err) { deps.log("merging the default branch", err); }
        if (watch.wasStopped()) return await ended({ kind: "stopped" });
        if (!(await git.contains(choice.branch, main)))
          return await failed(FAILED.defaultBranchMerge);
      }
    }
    deps.log("pushing");
    await git.push(choice.branch);
    pushed = true;

    if (!payload.spec) {
      await bestEffort("adding the reaction", linear.addEyes(issueId));
      if (inProgress) {
        expected = inProgress.id;
        await linear.setState(issueId, inProgress.id);
      }
      await bestEffort("adding the run link", linear.addLink(sessionId, LINK.run, deps.runUrl));
      await progress.summary(spec.title);
      await progress.thought(SPEC_STARTED);
    }
    const n = carry.wave ?? 1;
    if (graph.done) {
      await progress.plan(specChecklist(n, null, "pending"));
      return await ended({ kind: "done" });
    }
    // A single ticket needs no plan.
    await progress.plan(specChecklist(n,
      graph.wave.length === 0 ? null : { plan: graph.wave.length >= 2 ? "inProgress" : "canceled", build: "pending", merge: "pending" },
      "pending"));
    if (graph.wave.length === 0) return await ended({ kind: "stuck", graph });

    let wave = graph.wave;
    let notesCommentId: string | null = null;
    if (wave.length >= 2) {
      let notes: string | null = null;
      try {
        const tickets = await Promise.all(wave.map((c) => linear.getTicket(c.id)));
        const planned = await plan(spec, wave, tickets, { me, log: deps.log, watch: watch.watch }, deps, choice.branch);
        wave = planned.wave;
        notes = planned.notes;
      } catch (err) { deps.log("planning", err); }
      if (watch.wasStopped()) return await ended({ kind: "stopped" });
      if (notes !== null) {
        try { notesCommentId = await linear.postComment(issueId, notesComment(notes)); } catch (err) { deps.log("posting the wave notes", err); }
      }
      await progress.step(SPEC_PLAN.plan(n), notes !== null ? "completed" : "canceled");
    }
    await progress.step(SPEC_PLAN.build(n), "inProgress");
    // A response ends the turn, so a reply typed during planning is delivered before the builders start.
    await progress.milestone(building(wave));
    return { mode: "wave", wave: wave.map((c) => ({ issueId: c.id, identifier: c.identifier, notesCommentId })), spec: carry };
  } catch (err) {
    deps.log("the run", err);
    return failed(FAILED.runError);
  }
}
