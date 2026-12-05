// The build role: one ticket of a spec's wave, on its own runner. Triage when it needs it, then
// implement and review on the ticket branch cut from the spec branch. The spec's session hears this ticket's live line
// and milestones; its checklist and its outcome come from the merge job. The review and checks travel to the spec's PR
// in the ticket's built comment.
import { z } from "zod";
import { leaveInProgress, sessionStopped, workflowNote, type Kit, type Payload, type RunState } from "../../foreman.ts";
import { pickStates } from "../../linear.ts";
import { chooseBranch, decideOutcome, type Outcome } from "../../outcome.ts";
import type { PromptExtra } from "../../prompt.ts";
import { isTriagedReady, triage } from "../../stations/triage.ts";
import { BUILT_FOR_WAVE, FAILED, SET_ASIDE_FOR_WAVE, TRIAGED_IMPLEMENTING, WONTFIX_TEXT, recordMarkdown } from "../../voice.ts";
import { createWatch } from "../../watch.ts";
import { STEP_BUDGET_MS, buildAndReview, type Built } from "../review-loop.ts";
import type { ShipSpecDeps, WaveEntry } from "./start.ts";
import { notesText, outcomeComment, withRecord, type OutcomeKind } from "./text.ts";

// Ids and a fixed kind only: this is the build job's artifact.
export const buildOutcomeSchema = z.object({
  issueId: z.uuid(), kind: z.enum(["built", "set-aside", "stopped"]), priorStateId: z.uuid(),
});
export type BuildOutcome = z.infer<typeof buildOutcomeSchema>;

// What a person reads on the ticket when it is set aside.
const asked = (o: Outcome) =>
  o.kind === "propose" ? o.proposal : o.kind === "blocked" ? o.question : o.kind === "needs-info" ? o.questions
  : o.kind === "human" ? o.reason : o.kind === "failed" ? o.reason
  : o.kind === "wontfix" ? `${WONTFIX_TEXT[o.why]}\n\n${o.explanation}`
  : "";

// The label the spec's stuck summary shows for a set-aside ticket.
const commentKind = (o: Outcome): OutcomeKind =>
  o.kind === "done" ? "built" : o.kind === "failed" ? "failed" : o.kind === "human" ? "human"
  : o.kind === "wontfix" ? "wontfix" : "question";

export async function buildTicket(
  payload: Payload, entry: WaveEntry, deps: ShipSpecDeps & { outcome: { write(o: BuildOutcome): void } },
): Promise<BuildOutcome & { restoreFailed?: true }> {
  const { linear, git, progress } = deps;
  const { issueId: specId, sessionId, requestedAt } = payload;
  const startedAt = deps.now();
  const [me, spec, ticket, session] = await Promise.all([
    linear.appUserId(), linear.getTicket(specId), linear.getTicket(entry.issueId), linear.getSession(sessionId),
  ]);
  const specInProgress = pickStates(spec.teamStates).inProgress;
  const specStopped = (s: typeof spec, ss: typeof session) =>
    s.delegateId !== me || s.state.id !== specInProgress?.id || sessionStopped(ss, requestedAt);

  const { inProgress } = pickStates(ticket.teamStates);
  // A built ticket that was not merged is still In Progress; its retry restores it to where new work waits.
  const unstarted = ticket.teamStates.filter((s) => s.type === "unstarted").sort((a, b) => a.position - b.position)[0];
  const priorStateId = ticket.state.type === "started" ? unstarted?.id ?? ticket.state.id : ticket.state.id;
  const end = (kind: BuildOutcome["kind"]) => {
    const o: BuildOutcome = { issueId: ticket.id, kind, priorStateId };
    deps.outcome.write(o);
    return o;
  };
  if (specStopped(spec, session)) return end("stopped");

  const state: RunState = {
    issueId: ticket.id, sessionId, todoStateId: priorStateId, inProgressStateId: inProgress?.id ?? null, reported: false, quiet: true,
  };
  deps.state.write(state);

  const isStopped = async () => {
    const [s, t, ss] = await Promise.all([linear.getTicket(specId), linear.getTicket(ticket.id), linear.getSession(sessionId)]);
    return specStopped(s, ss) || t.state.id !== (inProgress ?? ticket.state).id;
  };
  // Never the checklist: builders run in parallel, and only the start and merge jobs write it.
  const watch = createWatch({ progress, isStopped, now: deps.now, every: deps.every, log: deps.log });
  const kit: Kit = { me, messages: session.messages, log: deps.log, watch: watch.watch };

  // The planner's notes count only as the app's own comment; a missing one means no notes.
  const readNotes = async () => {
    if (!entry.notesCommentId) return undefined;
    try {
      const c = await linear.getComment(entry.notesCommentId);
      return c.authorId === me ? notesText(c.body) ?? undefined : undefined;
    } catch (err) {
      deps.log("reading the wave notes", err);
      return undefined;
    }
  };
  // Triage and implement see the same spec and notes; the notes are read once, when the ticket first needs them.
  let extra: PromptExtra | undefined;
  const loadExtra = async () => extra ??= {
    spec: { identifier: spec.identifier, title: spec.title, description: spec.description }, notes: await readNotes(),
  };

  let triageEnd: Outcome | undefined;
  let built: Built | undefined;
  let error = false;
  let stopped = false;
  try {
    if (inProgress) await linear.setState(ticket.id, inProgress.id);
    const base = chooseBranch(spec.branchName, git.lookBranch).branch;
    let toImplement = ticket;
    if (!isTriagedReady(ticket.comments, me)) {
      const t = await triage(ticket, kit, deps, { base, extra: await loadExtra() });
      if ("kind" in t) triageEnd = t;
      else {
        toImplement = t;
        await progress.milestone(TRIAGED_IMPLEMENTING);
        if (await isStopped()) stopped = true;
      }
    }
    stopped ||= watch.wasStopped();
    if (!triageEnd && !stopped) {
      // A loop that ends with findings open, or without a review, still counts as built: the record says which.
      built = await buildAndReview(toImplement, kit, deps, isStopped,
        { base, extra: await loadExtra(), deadline: startedAt + STEP_BUDGET_MS, now: deps.now });
    }
  } catch (err) {
    error = true;
    deps.log("the run", err);
  }
  stopped ||= watch.wasStopped();
  const work = built?.work;
  if (work) {
    error ||= work.error;
    stopped ||= work.stopped;
  }

  let outcome: Outcome = triageEnd && !stopped ? triageEnd
    : decideOutcome({ stopped, error, result: work?.result, commits: work?.toDeliver ?? 0 });
  let note = "";
  if (work?.choice) {
    const { branch, continueFrom } = work.choice;
    try {
      // A retry's clean merge of the spec tip is not the agent's work, but the one-ticket merge needs it on origin.
      if (work.newCommits > 0 || continueFrom && await git.countCommits(`refs/remotes/origin/${branch}`, branch) > 0) {
        deps.log("pushing");
        await git.push(branch);
      }
    } catch (err) {
      deps.log("pushing", err);
      if (outcome.kind === "done") outcome = { kind: "failed", reason: FAILED.ticketPushFailed };
      note = await workflowNote(git, branch, deps.log);
    }
  }

  const result = end(outcome.kind === "done" ? "built" : outcome.kind === "stopped" ? "stopped" : "set-aside");
  // The restore first: a ticket left In Progress would read as busy to the next wave.
  let restored = true;
  if (outcome.kind !== "done") {
    try { await leaveInProgress(linear, state, priorStateId); } catch (err) { restored = false; deps.log("reporting", err); }
  }
  if (outcome.kind !== "stopped") {
    const comment = outcomeComment(commentKind(outcome),
      outcome.kind === "done" ? withRecord(outcome.summary, recordMarkdown(built!.review, built!.checks))
      : [asked(outcome), note].filter(Boolean).join("\n\n"));
    try { await linear.postComment(ticket.id, comment); } catch (err) { deps.log("posting the outcome", err); }
    // A response ends the turn. The spec's checklist is the merge job's.
    await progress.milestone(outcome.kind === "done" ? BUILT_FOR_WAVE : SET_ASIDE_FOR_WAVE);
  }
  if (restored) deps.state.write({ ...state, reported: true });
  // The job then fails, so its cleanup step tries the restore again; the outcome file is already written.
  return restored ? result : { ...result, restoreFailed: true };
}
