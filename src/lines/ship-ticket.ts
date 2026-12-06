import type { Activity } from "../agent-session.ts";
import { checkConditions, sameRepo } from "../conditions.ts";
import {
  sessionStopped, workflowNote,
  type AgentInput, type GitDeps, type Kit, type Linear, type PrDeps, type RunState,
} from "../foreman.ts";
import type { DispatchPayload } from "../github-app.ts";
import { briefOf, findLedger, planEntries, renderLedger, writeLedger, type Decision } from "../ledger.ts";
import { pickStates } from "../linear.ts";
import { ticketPrBody, type PrText } from "../pr-body.ts";
import type { Progress } from "../progress.ts";
import { buildFixPrompt, buildPrPrompt, buildReplyPrompt, buildWorkPrompt } from "../prompt.ts";
import { SafeError } from "../safe-error.ts";
import { countWork } from "../stations/implement.ts";
import { PR_TIMEOUT_MS, writePr } from "../stations/pr.ts";
import { REVIEW_TIMEOUT_MS, type ReviewResult } from "../stations/review.ts";
import type { SavedSession } from "../saved-session.ts";
import type { Transcript } from "../sandbox.ts";
import {
  REPLY_TIMEOUT_MS, WORK_TIMEOUT_MS, asLoopResult, resumeWork, work, type Continue, type WorkResult, type WorkRun,
} from "../stations/work.ts";
import {
  CI_NOTE, FAILED, HEADLINE, LINK, PR_SETTING, REPLY_TAKEN, REQUEST_TAKEN, SAFE, TAKE_ALL, closing, decideBody, handOff, reviewStep, utcTime,
} from "../voice.ts";
import { createWatch } from "../watch.ts";
import { MATCH_MS, alreadyTaken, requestMessage, waitForReply } from "./linger.ts";
import { PR_RESERVE_MS, STEP_BUDGET_MS, reviewAndFix, type Built } from "./review-loop.ts";

type Done = Extract<WorkResult, { status: "done" }>;
type Ask = Extract<WorkResult, { status: "ask" }>;

export type ShipTicketDeps = {
  linear: Linear;
  git: GitDeps;
  pr: PrDeps;
  // Opt-in: a token for the push and PR of a finished run, so the PR's CI runs without approval.
  appToken?: () => Promise<string>;
  // The working session; with `resume`, it continues that Claude session in the job's sandbox, and with `restore`
  // it first writes an earlier job's transcript of it there.
  runWork(a: AgentInput & { resume?: string; restore?: Transcript }): Promise<{ result: WorkResult; sessionId: string | null }>;
  // The ticket's working session kept between jobs, so a later reply continues it. Save reads the transcript
  // from the job's sandbox. Without it every job starts a fresh session from the ledger.
  sessions?: {
    load(issueId: string): Promise<SavedSession | null>;
    save(issueId: string, s: { sessionId: string; branch: string; readUntil: string }): Promise<void>;
  };
  runReview(a: AgentInput): Promise<ReviewResult>;
  runPr(a: AgentInput): Promise<PrText>;
  // The session's job card and live line; never throws.
  progress: Progress;
  state: { write(s: RunState): void };
  repo: string;
  runUrl: string;
  now(): number;
  every(ms: number, fn: () => void): () => void;
  // Removes known secret values from agent text before it reaches Linear.
  redact(text: string): string;
  // How long a job waits for a reply after asking the person to decide.
  lingerMs: number;
  sleep(ms: number): Promise<void>;
  // Must print the step and the error's class only; errors can carry ticket text.
  log(step: string, err?: unknown): void;
};

export type ShipTicketResult = "done" | "skipped" | "asked" | "answered" | "triaged" | "stopped" | "failed";

// How a run that set out to deliver ends. `reason` is our own text: agent output never goes into it.
type Outcome = { kind: "done" } | { kind: "stopped" } | { kind: "failed"; reason: string };

const paragraphs = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

export async function shipTicket(
  payload: DispatchPayload, deps: ShipTicketDeps,
): Promise<ShipTicketResult> {
  const { linear, git, pr, progress } = deps;
  const { issueId, sessionId, requestedAt } = payload;

  const bestEffort = async (step: string, write: Promise<unknown>) => {
    try { await write; } catch (err) { deps.log(step, err); }
  };
  const stoppedSince = (s: Awaited<ReturnType<Linear["getSession"]>>) => sessionStopped(s, requestedAt);

  // Linear holds replies written during a run and delivers them after the closing message.
  // Without the delegate, such a reply cannot restart a stopped run.
  const removeDelegate = async () => {
    if ((await linear.getTicket(issueId)).delegateId === me) await linear.clearDelegate(issueId);
  };

  const [me, ticket, session] = await Promise.all([
    linear.appUserId(), linear.getTicket(issueId), linear.getSession(sessionId),
  ]);
  const check = checkConditions(ticket, me);
  // Public log: fixed text only, nothing from the ticket.
  const skip = (why: string) => { deps.log(`skipped: ${why}`); return "skipped" as const; };
  if (!check.ok) return skip("the ticket does not meet the start conditions");
  if (!sameRepo(check.repo, deps.repo)) return skip("the repo label names another repository");
  // A request with a person message is judged by the marks of the jobs that read it (below), since a reply sent
  // while a job built is followed by that job's end without being read. One without falls back to state history.
  if (!requestMessage(session, requestedAt) && await linear.leftStartedAfter(issueId, requestedAt)) {
    return skip("this request is older than the last run's end");
  }
  if (stoppedSince(session)) {
    try {
      await removeDelegate();
      await linear.postActivity(sessionId, closing({ kind: "stopped" }, { note: "", runUrl: deps.runUrl }));
    } catch (err) {
      deps.log("reporting", err);
      return "failed"; // nothing was reported, so cleanup tries.
    }
    return "stopped";
  }
  // A message an earlier job read, at its start or in its linger, also queued this run.
  if (alreadyTaken(session, requestedAt)) return skip("the reply was already answered");

  const deadline = deps.now() + STEP_BUDGET_MS;
  const { inProgress, inReview, triaged } = pickStates(ticket.teamStates);
  const state: RunState = {
    issueId, sessionId, todoStateId: ticket.state.id, inProgressStateId: inProgress?.id ?? null, reported: false,
  };
  deps.state.write(state);

  // Marks the person messages so far as read, so their queued runs skip. The session is read again after the mark,
  // so a message sent just before it is one this job sees.
  let seen = session;
  if (session.messages.some((m) => m.from === "person")) {
    await progress.thought(REQUEST_TAKEN);
    try { seen = await linear.getSession(sessionId); } catch (err) { deps.log("reading the session", err); }
  }

  // Where the run holds the ticket: where it started, or In Progress once the agent edits a file.
  const held = new Set([ticket.state.id, ...(inProgress ? [inProgress.id] : [])]);
  const isStopped = async () => {
    const [t, s] = await Promise.all([linear.getTicket(issueId), linear.getSession(sessionId)]);
    return t.delegateId !== me || !held.has(t.state.id) || stoppedSince(s);
  };
  // The agent's first file edit moves the ticket to In Progress. live() calls this, so it never throws.
  let moving = Promise.resolve();
  const moveOnFirstWrite = () => {
    if (inProgress) progress.onFirstWrite(() => {
      moving = moving.then(() => linear.setState(issueId, inProgress.id)).catch((err) => deps.log("moving to In Progress", err));
    });
  };
  // Moves the ticket only if it is still where the run holds it, so a person's move stands.
  const moveTo = async (to: string) => {
    await moving;
    const { state: now } = await linear.getTicket(issueId);
    if (held.has(now.id) && now.id !== to) await linear.setState(issueId, to);
  };

  const watch = createWatch({ progress, isStopped, now: deps.now, every: deps.every, log: deps.log });
  const kit: Kit = { me, messages: seen.messages, log: deps.log, watch: watch.watch };
  // Each station is one collapsible section of the Actions log.
  const section = async <T>(name: string, station: () => Promise<T>): Promise<T> => {
    deps.log(`::group::${name}`);
    try { return await station(); } finally { deps.log("::endgroup::"); }
  };
  const push = async (branch: string, token?: string): Promise<{ ok: true } | { ok: false; why: string }> => {
    try {
      deps.log("pushing");
      await git.push(branch, token);
      return { ok: true };
    } catch (err) {
      deps.log("pushing", err);
      return { ok: false, why: await workflowNote(git, branch, deps.log) };
    }
  };
  // The ledger is written only when the job pauses or ends; the first write's id keeps later ones on the same comment.
  const prior = findLedger(ticket.comments, me);
  let ledgerId: string | null = null;
  // The brief of the newest ledger, so an answer, which carries none, keeps it.
  let ledgerBrief = prior ? briefOf(prior.body) : "";
  // The newest ledger's text, for a fresh session that takes over from one that could not resume.
  let ledgerBody = prior?.body ?? null;
  const ledger = (decisions: Decision[], brief: string) => {
    ledgerBrief = brief;
    const body = ledgerBody = deps.redact(renderLedger(decisions, brief));
    return bestEffort("writing the ledger", (async () => {
      ledgerId = await writeLedger(linear, ticket, me, body, ledgerId);
    })());
  };
  // What is left of the step budget for a reply's resume, once the review and the PR are kept back.
  const leftForReply = () => deadline - deps.now() - REVIEW_TIMEOUT_MS - PR_RESERVE_MS;

  let run: WorkRun | undefined;
  let done: Done | undefined; // the latest finished build, a fix round's included
  let built: Built | undefined;
  let stopped = false;
  let error = false;
  // A run that ends without building: the person decides, an answer, or a verdict.
  let end: "asked" | "answered" | "triaged" | undefined;
  let say: Activity | undefined;
  let graduate: string | undefined;
  let drop = false;

  // Sends a reply or a fix round into the working session, where it stopped.
  const resume = async (prompt: string, limitMs: number): Promise<WorkResult> => {
    if (!run?.choice || !run.sessionId) throw new SafeError("no working session to resume");
    const out = await resumeWork(kit, deps, { branch: run.choice.branch, sessionId: run.sessionId, prompt, limitMs });
    run.sessionId = out.sessionId ?? run.sessionId;
    return out.result;
  };

  try {
    await bestEffort("adding the reaction", linear.addEyes(issueId));
    await bestEffort("adding the run link", linear.addLink(sessionId, LINK.run, deps.runUrl));
    await progress.headline(HEADLINE.reading);
    progress.followTodos();
    // The session keeps the last job's plan until this job's first TodoWrite, so clear it now.
    await progress.tail([]);
    moveOnFirstWrite();
    const last = kit.messages.filter((m) => m.from === "person").at(-1);
    const request = last && Date.parse(last.at) >= Date.parse(requestedAt) - MATCH_MS ? last.body : null;
    const inTriage = ticket.state.type === "triage";
    // A reply to an earlier job continues its session, with every person message that session has not read.
    let saved: Continue | undefined;
    if (deps.sessions && request !== null) {
      try {
        const s = await deps.sessions.load(issueId);
        const unread = s ? kit.messages.filter((m) => m.from === "person" && Date.parse(m.at) > Date.parse(s.readUntil)) : [];
        if (s && unread.length > 0) {
          saved = {
            sessionId: s.sessionId, branch: s.branch, restore: { dir: s.dir, transcript: s.transcript },
            prompt: buildReplyPrompt(unread.map((m) => m.body).join("\n\n")),
          };
        }
      } catch (err) { deps.log("reading the saved session", err); }
    }
    const r0 = run = await section("Work", () => work(ticket, kit, deps, isStopped, { inTriage, ledger: ledgerBody, request, saved }));

    // Each round of decisions: post it, leave In Progress, and wait for a reply to resume with.
    // After the first round, a reply counts from the last one taken, so one sent while the session resumed is not missed.
    // A question asked mid-round gets its answer, the round's decisions stay open, and the job waits again.
    let lastTaken: string | undefined;
    let asked: Ask | undefined;
    let fellBack = false;
    for (
      let r = r0.result;
      (r?.status === "ask" || (r?.status === "answer" && asked)) && !r0.error && !r0.stopped && !watch.wasStopped();
      r = r0.result
    ) {
      if (r.status === "ask") asked = r;
      const open = asked!.decisions.filter((d) => d.by === "you" && d.open);
      let note = "";
      if (r0.newCommits > 0) {
        const pushed = await push(r0.choice!.branch);
        if (!pushed.ok) note = paragraphs(FAILED.partialPushFailed, pushed.why);
      }
      if (r.status === "ask") await ledger(r.decisions, r.brief);
      await progress.tail(planEntries(asked!.decisions));
      // Out of In Progress before the post: Linear delivers a reply held during the turn as soon as the post lands,
      // and its queued run must not take the move for the end of a later run.
      await moveTo(state.todoStateId);
      const since = lastTaken ?? new Date(deps.now()).toISOString();
      const post: Activity = r.status === "ask"
        ? { type: "elicitation", body: deps.redact(paragraphs(decideBody(r.lead, open), note)), options: [{ label: TAKE_ALL, value: TAKE_ALL }] }
        : { type: "response", body: deps.redact(paragraphs(r.answer, note)) };
      await linear.postActivity(sessionId, post);
      // The reviewer reads the session as this job saw it at the start, so it grows with the exchange.
      kit.messages.push({ from: "agent", body: post.body, at: since });
      // The linger ends early enough for a full resume, the review and the PR; without that time, or a session id
      // to resume, there is no linger, and a reply restarts from the ledger.
      const until = Math.min(deps.now() + deps.lingerMs, deps.now() + leftForReply() - REPLY_TIMEOUT_MS);
      let reply: Awaited<ReturnType<typeof waitForReply>> = { kind: "timeout" };
      if (until > deps.now() && r0.sessionId) {
        await progress.headline(HEADLINE.decide(open.length, utcTime(until)));
        reply = await waitForReply({
          getSession: () => linear.getSession(sessionId), since, requestedAt, until, now: deps.now, sleep: deps.sleep,
        });
      }
      if (reply.kind === "stopped") { stopped = true; break; }
      if (reply.kind === "timeout") {
        await progress.headline(HEADLINE.decideLater(open.length));
        end = "asked";
        break;
      }
      // The mark a queued run for this reply finds, so it skips. Every person message this job has not read is
      // taken with the reply and read after the mark: one sent while the session built or resumed, or a second reply.
      await progress.thought(REPLY_TAKEN);
      let taken: Kit["messages"] = [{ from: "person", body: reply.body, at: reply.at }];
      try {
        const read = new Set(kit.messages.filter((m) => m.from === "person").map((m) => m.at));
        const unread = (await linear.getSession(sessionId)).messages.filter((m) => m.from === "person" && !read.has(m.at));
        if (unread.length > 0) taken = unread;
      } catch (err) { deps.log("reading the session", err); }
      lastTaken = taken.at(-1)!.at;
      kit.messages.push(...taken);
      // The round's decisions wait for the resumed result to report them as decided.
      await progress.tail(planEntries(asked!.decisions).map((e) => (e.status === "completed" ? e : { ...e, status: "pending" })));
      await progress.headline(HEADLINE.reading);
      moveOnFirstWrite();
      const replied = taken.map((m) => m.body).join("\n\n");
      await section("Work", async () => {
        try { r0.result = await resume(buildReplyPrompt(replied), Math.min(REPLY_TIMEOUT_MS, leftForReply())); } catch (err) {
          r0.result = undefined;
          deps.log("the run", err);
          if (watch.wasStopped() || fellBack || leftForReply() <= 0) { r0.error = true; return; }
          // Once per job: a fresh session takes the reply as its request, with the ledger, so the reply is not lost.
          // It runs on the branch the sandbox holds, so the round's commits stay and are counted from the same start.
          fellBack = true;
          try {
            const prompt = buildWorkPrompt(ticket, kit.messages, kit.me, { inTriage, ledger: ledgerBody, request: replied });
            const out = await resumeWork(kit, deps, { branch: r0.choice!.branch, prompt, limitMs: Math.min(WORK_TIMEOUT_MS, leftForReply()) });
            r0.result = out.result;
            r0.sessionId = out.sessionId;
          } catch (again) {
            r0.error = true;
            deps.log("the run", again);
          }
        }
      });
      try { if (await isStopped()) r0.stopped = true; } catch (err) { r0.error = true; deps.log("checking Linear", err); }
      await countWork(git, r0, undefined, deps.log);
    }

    const r = r0.result;
    stopped ||= r0.stopped || watch.wasStopped();
    error ||= r0.error;
    if (!end && !stopped && !error && r?.status === "answer") {
      if (r.decisions.length > 0) await ledger(r.decisions, ledgerBrief);
      await progress.tail(planEntries(r.decisions));
      await progress.headline(HEADLINE.answered);
      say = { type: "response", body: r.answer };
      end = "answered";
    } else if (!end && !stopped && !error && r?.status === "verdict") {
      await ledger(r.decisions, r.brief);
      await progress.tail(planEntries(r.decisions));
      await progress.headline(HEADLINE.triaged(r.headline));
      say = { type: r.verdict === "needs-info" ? "elicitation" : "response", body: r.message };
      // Today's rule: a verdict other than needs-info moves a ticket out of Triage.
      if (r.verdict !== "needs-info" && ticket.state.type === "triage") graduate = triaged?.id;
      drop = r.verdict === "human" || r.verdict === "wontfix";
      end = "triaged";
    } else if (!end && !stopped && !error && r?.status === "done") {
      done = r;
      await progress.tail(planEntries(r.decisions));
      if (r0.toDeliver > 0 && r0.choice) {
        built = await section("Review", () => reviewAndFix(ticket, kit, deps, isStopped, { ...r0, result: asLoopResult(r) }, {
          deadline, now: deps.now,
          // The reviewer checks the build against the brief and every decision, the person's answers included.
          extra: { brief: renderLedger(r.decisions, r.brief) },
          fix: async (findings, limitMs) => {
            deps.log("running a fix round");
            const fixed = await resume(buildFixPrompt(findings), limitMs);
            if (fixed.status === "done") done = fixed;
            return asLoopResult(fixed);
          },
        }));
        // The review's result is a step, so it comes before the decisions, which end the card.
        await progress.tail([{ content: reviewStep(built.review), status: "completed" }, ...planEntries(done.decisions)]);
      }
    }
  } catch (err) {
    error = true;
    deps.log("the run", err);
  }
  stopped ||= watch.wasStopped();
  const counted = built?.work ?? run;
  if (counted) {
    error ||= counted.error;
    stopped ||= counted.stopped;
  }
  const choice = run?.choice;
  const newCommits = counted?.newCommits ?? 0;
  const decide = (): Outcome => stopped ? { kind: "stopped" } : error ? { kind: "failed", reason: FAILED.runError }
    : !done ? { kind: "failed", reason: FAILED.noResult }
    : (counted?.toDeliver ?? 0) === 0 ? { kind: "failed", reason: FAILED.noCommits } : { kind: "done" };

  // A run that set out to deliver: the PR writer, the push and the PR, as before the working session.
  let outcome: Outcome | undefined = end ? undefined : decide();
  let note = "";
  let ciNote = "";
  let token: string | undefined;
  let prUrl = "";
  let pushTried = false;
  if (outcome?.kind === "done") {
    const branch = choice!.branch;
    const base = built!.base;
    // Without a review base there is no range to describe, so the body falls back to code-built text.
    const text: PrText | null = await section("Pull request", async () => {
      if (base === null) return null;
      let head: string, prompt: string;
      // buildPrPrompt refuses a range that is not two SHAs (SafeError), since the writer types it into a shell.
      try {
        head = await git.head(branch);
        // The brief goes with every decision, so the PR flags the ones I made.
        prompt = buildPrPrompt({ range: { base, head }, work: [{ ...ticket, brief: renderLedger(done!.decisions, done!.brief), summary: done!.summary }] });
      } catch (err) { deps.log("the PR writer", err); return null; }
      return writePr(kit, deps, { branch, head, prompt, limitMs: Math.min(PR_TIMEOUT_MS, deadline - deps.now()) });
    });
    // A stop between stations, as the loop checks after each: one during the writer ends the run before the PR opens.
    stopped ||= watch.wasStopped();
    if (!stopped) try { stopped = await isStopped(); } catch (err) { error = true; deps.log("checking Linear", err); }
    if (stopped || error) outcome = decide();
    if (outcome.kind === "done" && deps.appToken) {
      try { token = await deps.appToken(); } catch (err) {
        deps.log("making the App token", err);
        ciNote = CI_NOTE;
      }
    }
    pushTried = outcome.kind === "done";
    if (outcome.kind === "done" && newCommits > 0) {
      const pushed = await push(branch, token);
      if (!pushed.ok) {
        outcome = { kind: "failed", reason: FAILED.pushFailed };
        note = pushed.why;
      }
    }
    if (outcome.kind === "done") {
      const { title, body } = ticketPrBody({ text, ticket, summary: done!.summary, checks: built!.checks, review: built!.review });
      try {
        deps.log("opening the pull request");
        prUrl = choice!.openPr === null
          ? await pr.create({ branch, title, body }, token)
          : await pr.update(choice!.openPr, { title, body }, token);
        await progress.link(LINK.pr, prUrl);
      } catch (err) {
        deps.log("opening the pull request", err);
        outcome = { kind: "failed", reason: FAILED.prFailed };
        if (choice!.openPr === null && !token) outcome.reason += ` ${PR_SETTING}`;
      }
    }
  }
  // The work's own commits, when the run ends early: what reached GitHub is the note.
  if (outcome && outcome.kind !== "done" && !pushTried) {
    if (newCommits > 0 && choice) {
      const pushed = await push(choice.branch);
      note = pushed.ok ? (outcome.kind === "failed" ? SAFE.partialPushed(choice.branch) : "")
        : paragraphs(FAILED.partialPushFailed, pushed.why);
    } else if (outcome.kind === "failed" && outcome.reason !== FAILED.noCommits) {
      // The push is this run's only write to GitHub. "No commits" already says there is nothing to deliver.
      note = SAFE.nothingPushed;
    }
  }
  if (done && outcome) await ledger(done.decisions, done.brief);
  if (outcome) {
    await progress.headline(outcome.kind === "done" ? HEADLINE.prReady(done!.headline)
      : outcome.kind === "stopped" ? HEADLINE.stopped : HEADLINE.failed);
  }

  // A run waiting on the person keeps its open decisions on the card; any other ends every step left.
  if (end !== "asked") await progress.end();
  try {
    if (graduate) await moveTo(graduate);
    else if (outcome?.kind === "done") { if (inReview) await moveTo(inReview.id); }
    else await moveTo(state.todoStateId);
    if (stopped || drop) await removeDelegate();
    if (outcome?.kind === "done") {
      const decided = done!.decisions.filter((d) => d.by === "me");
      await progress.ran(built!.checks);
      say = { type: "response", body: handOff(done!.summary, { decided, open: built!.review.open.length, prUrl, ciNote }) };
    } else if (outcome) say = closing(outcome, { note, runUrl: deps.runUrl });
    // Every closing post can carry agent text (an answer, a summary, a workflow patch), so all are redacted here.
    if (say) await linear.postActivity(sessionId, { ...say, body: deps.redact(say.body) });
    deps.state.write({ ...state, reported: true });
  } catch (err) {
    deps.log("reporting", err);
    return "failed"; // reported is still false, so cleanup tries again.
  }
  // After the closing post, so it does not wait on this; a reply's queued job starts only once this one ends.
  if (deps.sessions && run?.sessionId && run.choice) {
    const readUntil = kit.messages.filter((m) => m.from === "person").at(-1)?.at ?? requestedAt;
    await bestEffort("saving the session", deps.sessions.save(issueId, { sessionId: run.sessionId, branch: run.choice.branch, readUntil }));
  }
  return end ?? outcome!.kind;
}
