// Every fixed sentence a person reads in Linear, in one voice: plainspoken, owns the floor
// and leaves the decision to the Owner, candid about risk, brief. No name: Linear shows it.
// The worker imports this file, so it stays free of node: modules.
import type { Activity } from "./agent-session.ts";
import type { Check, WontfixWhy } from "./outcome.ts";
import type { ReviewEnd } from "./stations/review.ts";

export type Ref = { identifier: string; url: string };
// A bare Linear URL renders as a mention. If it ever doesn't, return r.identifier here.
export const ref = (r: Ref): string => r.url;
const refs = (rs: Ref[]) => rs.map(ref).join(", ");
const paragraphs = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

// Starting (worker)

export const NOT_A_TICKET = "I only work on tickets for now. Delegate a ticket to me and I'll take it from there.";

export const cantStartYet = (missing: string[]) =>
  paragraphs("I can't start this yet:", missing.map((m) => `- ${m}`).join("\n"), "Reply when that's done and I'll start.");

export const MISSING = {
  delegate: "Delegate this ticket to me.",
  state: "Move the ticket to Todo, Backlog or Triage.",
  started: "It's In Progress or a similar state, so a run may still be going, or someone moved it there by hand. " +
    "A run that is going won't see this message, and moving the ticket stops it. Move the ticket to Todo and reply to start a new run.",
  repoLabel: "Add a repo label such as `repo:owner/name`, so I know which repository to work in.",
  oneRepoLabel: (n: number) => `Keep only one repo label. I found ${n}, and I work in one repository per ticket.`,
  specBusy: (spec: Ref) => `Wait for its spec ${ref(spec)}: I'm building it, and that run builds this ticket too.`,
  blockers: (open: Ref[], spec: Ref) =>
    `Finish its blockers first: ${refs(open)}. Or delegate its spec ${ref(spec)} to me and I'll build them together.`,
};

export const appNotInstalled = (repo: string) =>
  `The GitHub App isn't installed on ${repo}, so I can't start a run there. Install it, then reply and I'll try again.`;

export const dispatched = (repo: string) =>
  `Got it. I'll work on this in \`${repo}\` and check back when there's a PR or a question.`;

export const DISPATCH_FAILED =
  "Something went wrong before the run could start. If no run shows up, reply and I'll try again.";

// Progress

export const TRIAGED_IMPLEMENTING = "Triage is done and the brief is on the ticket. Moving on to the code.";

// A spec builder's progress lines start with `${ref(ticket)}: `.
export const stillWorking = (minutes: number) => `Still working, ${minutes} minutes in.`;

// Milestones: permanent lines, each posted as a response so a reply typed during a station reaches the next one.
export const BUILT_FOR_WAVE = "The code is done. It goes into the spec branch when the wave merges.";
export const SET_ASIDE_FOR_WAVE = "I set this ticket aside. Its comment on the ticket says why.";

// A spec session's checklist: the stations a run goes through.
export const SPEC_PLAN = {
  plan: (wave: number) => `Plan wave ${wave}`,
  build: (wave: number) => `Build wave ${wave}`,
  merge: (wave: number) => `Merge wave ${wave}`,
  pr: "Pull request",
};

// Links on the session.
export const LINK = { run: "Run", pr: "Pull request" };

// The live line: one ephemeral action, "action parameter", replaced by the next. The parameter is a path or command.
export const LIVE = {
  read: "Reading",
  edit: "Editing",
  write: "Writing",
  run: "Running",
  search: "Searching for",
  find: "Looking for files",
  web: "Searching the web for",
  fetch: "Reading",
  subagent: "Handing off to a subagent:",
  skill: "Using the skill",
  todo: "Updating my to-do list",
  other: "Using",
};

// A check the agent ran, as a finished row in the session: "Ran npm test", with its result.
export const RAN = "Ran";

// Diagnostics: the session, not the public run log, is where a person sees inside a run.

// Leads the agent's own text, which follows in a code block.
export const resultEvidence = (station: string, matched: boolean) => matched
  ? `The ${station} agent's \`<result>\` isn't one I can use. Here is what it held, with known secrets removed:`
  : `The ${station} agent ended without a \`<result>\`. Here is the end of its output, with known secrets removed:`;

export const SPEC_STARTED = "On it. I'll build the spec in waves and post each one as it starts.";

export const building = (wave: Ref[]) => `Building this wave: ${refs(wave)}.`;

export const mergedNext = (done: Ref[], next: Ref[]) =>
  [done.length ? `Merged ${refs(done)}.` : "", `Next up: ${refs(next)}.`].filter(Boolean).join(" ");

// Closing

const prLine = (prUrl: string) => (prUrl ? `Pull request to review: ${prUrl}` : "");
const readyForReview = (prUrl: string) => (prUrl ? `Ready for review: ${prUrl}` : "");

// What happened, what is safe, the next step, and the run link last.
export const failure = (reason: string, runUrl: string, note = "") =>
  paragraphs(reason, note, "Reply and I'll try again.", `Run log: ${runUrl}`);

// A ticket run that ends without a pull request.
export function closing(outcome: { kind: "stopped" } | { kind: "failed"; reason: string }, o: { note: string; runUrl: string }): Activity {
  return outcome.kind === "stopped"
    ? { type: "response", body: paragraphs("I've stopped. Delegate this ticket to me again to restart.", o.note) }
    : { type: "error", body: failure(outcome.reason, o.runUrl, o.note) };
}

// The hand-off: the agent's short summary (what changed, then anything not checked), one line per decision I made
// that would have been the person's, open review findings, the CI note, and last the PR to review. A decision's
// reason stays in the PR and the ledger comment; the checks are rows in the session, posted just before.
export const handOff = (
  summary: string, o: { decided?: { text: string; why: string }[]; open: number; prUrl: string; ciNote: string },
) =>
  paragraphs(
    summary,
    (o.decided ?? []).map((d) => `- ${DECISION.mine}: ${d.text.replace(/\.$/, "")}`).join("\n"),
    o.open > 0 ? reviewOpenNote(o.open) : "", o.ciNote, readyForReview(o.prUrl),
  );

export const specBuilt = (merged: Ref[], prUrl: string, ciNote: string) =>
  paragraphs(`The spec is built. Merged into its branch: ${refs(merged)}.`, prLine(prUrl), ciNote);

export const specAlreadyMerged = (prUrl: string) =>
  paragraphs("Every ticket in this spec is already merged, so there's nothing left for me to build.", `Its pull request: ${prUrl}`);

export const specStuck = (o: { setAside: { ticket: Ref; label: string; text: string }[]; busy: Ref[]; waiting: Ref[] }) =>
  paragraphs(
    ...o.setAside.map((t) => `**${ref(t.ticket)} · ${t.label}**\n\n${t.text}`),
    o.busy.length ? `Busy elsewhere, so I left them alone: ${refs(o.busy)}.` : "",
    o.waiting.length ? `Waiting on their blockers: ${refs(o.waiting)}.` : "",
    "Reply when these are sorted and I'll continue the spec.",
  );

export const STOPPED_SPEC = "I've stopped the spec. Delegate it to me again to restart.";

export const runEnded = (runUrl: string) => failure("The run ended before I could report a result.", runUrl);

// Reasons and notes. A reason is our own text: agent output never goes into it.

export const FAILED = {
  runError: "The run ended with an error.",
  noResult: "The agent finished without a result I could use.",
  noCommits: "The agent said it was done but made no commits, so there's nothing to open a pull request from.",
  pushFailed: "I couldn't push the commits, so nothing from this run reached GitHub.",
  // A spec ticket's build job: a push is one ref update, so a failed one leaves that ticket's branch as it was.
  ticketPushFailed: "I couldn't push this ticket's commits, so its branch on GitHub is unchanged.",
  // A note, not a reason: the outcome is blocked or stopped, and its commits did not reach the branch.
  partialPushFailed: "I couldn't push the partial work.",
  prFailed: "The commits are pushed, but I couldn't open or update the pull request.",
  noOpenTickets: "The spec has no open tickets left and none of them merged, so there's nothing to open a pull request for.",
  defaultBranchMerge: "I couldn't merge the default branch into the spec branch.",
  cancelled: "The run was cancelled in GitHub Actions.",
  mergedPushFailed: "I merged this wave's tickets but couldn't push the spec branch.",
  builderNoResult: "The build job for this ticket ended without a result, so I set it aside.",
  notMerged: "I couldn't merge this ticket's branch into the spec branch, so I set it aside.",
};

export const PR_SETTING =
  "If this is the repository's first run, check that Settings › Actions › General › Allow GitHub Actions to create and approve pull requests is on.";

export const CI_NOTE = "CI on this pull request is waiting for approval, because I couldn't make a GitHub App token. " +
  "Check the repository's `FACTORY_APP_ID` and `FACTORY_APP_PRIVATE_KEY` secrets, and that the App has the " +
  "Pull requests (Read and write) permission, accepted on its installation. The run log shows which one failed.";

const WORKFLOW_WHY = "The commits change files in `.github/workflows`, which I'm not allowed to push: " +
  "a ticket must not be able to change what runs with the repository's secrets.";
const WORKFLOW_ASK = "or reply and ask me to do it without touching those files.";
export const WORKFLOW_NOTE = `${WORKFLOW_WHY} Apply this patch by hand, ${WORKFLOW_ASK}`;
export const WORKFLOW_NOTE_TOO_LARGE = `${WORKFLOW_WHY} The patch is too large to show here, so make the change by hand, ${WORKFLOW_ASK}`;

// What is safe after a failure: a note under the reason, said only where the code path knows it.
export const SAFE = {
  nothingPushed: "Nothing from this run reached GitHub.",
  partialPushed: (branch: string) => `The work so far is pushed to \`${branch}\`.`,
  specBranchUntouched: "This step pushed nothing to the spec branch.",
  waveNotOnSpec: "The spec branch on GitHub has none of this wave's tickets.",
  waveOnSpec: (merged: Ref[]) => `These are merged into the spec branch on GitHub: ${refs(merged)}.`,
};

// Leads a won't-do comment on a spec's ticket, above the explanation.
export const WONTFIX_TEXT: Record<WontfixWhy, string> = {
  "already-implemented": "This is already implemented, so there's nothing to build. Close the ticket or take it out of the spec.",
  rejected: "I'd advise against building this, for the reasons below. Close the ticket or take it out of the spec.",
  "cannot-reproduce": "I couldn't reproduce this. Add steps that reproduce it, or close the ticket or take it out of the spec.",
};

// Leads triage's won't-do comment on the ticket, above the explanation.
export const TRIAGE_WONTFIX_HEAD: Record<WontfixWhy, string> = {
  "already-implemented": "This is already implemented, so there's nothing to build.",
  rejected: "I'd advise against building this, for the reasons below.",
  "cannot-reproduce": "I couldn't reproduce this.",
};

// The review, as a person reads it under a "Review" heading: in the PR, and in a spec ticket's comment before any PR exists.

export const REVIEW_SAID = {
  approved: (rounds: number) => rounds === 1 ? "Passed on the first round." : `Passed after ${rounds} rounds.`,
  open: (rounds: number) =>
    `Blocking findings were still open after ${rounds} ${rounds === 1 ? "round" : "rounds"}. Please check these:`,
  notRun: "The automated review didn't run, so nobody but you has reviewed this change.",
  notRunOutOfTime: "The automated review didn't run because the run reached its time limit, so nobody but you has reviewed this change.",
  outOfTime: "I ran out of time for another review round.",
  unchecked: "The last fix round didn't finish. Its commits are on the branch, unchecked and unreviewed.",
  question: "I stopped fixing the review findings because I need your call on this:",
};

// One line per check the implementer ran.
export const evidenceLines = (checks: Check[]): string =>
  checks.length ? checks.map((c) => `- \`${c.command}\`: ${c.result}`).join("\n") : "No checks were reported.";

export function reviewLines(r: ReviewEnd): string {
  const said = r.status === "approved" ? REVIEW_SAID.approved(r.rounds)
    : r.status === "open" ? REVIEW_SAID.open(r.rounds) : r.outOfTime ? REVIEW_SAID.notRunOutOfTime : REVIEW_SAID.notRun;
  const lines = [said, ...r.open.map((f) => `- \`${f.where}\`: ${f.text}`)].join("\n");
  return paragraphs(
    lines,
    r.status === "open" && r.outOfTime ? REVIEW_SAID.outOfTime : "",
    r.unchecked ? REVIEW_SAID.unchecked : "",
    ...(r.question ? [REVIEW_SAID.question, r.question] : []),
  );
}

export const reviewMarkdown = (r: ReviewEnd): string => `**Review**\n${reviewLines(r)}`;

// What a spec ticket's built comment carries for the spec's PR: its review and checks.
export const recordMarkdown = (r: ReviewEnd, checks: Check[]): string =>
  paragraphs(reviewMarkdown(r), `**Checks**\n${evidenceLines(checks)}`);
export const REPLY_TAKEN = "Got your reply. Picking it up.";
// A job's mark that it read the session's messages so far; the queued run of any of them skips.
export const REQUEST_TAKEN = "On it. Reading the ticket and this thread.";

// The board: the session's headline and plan, and the decisions a person is asked to make.

export const HEADLINE_MAX = 80;
export const STEP_MAX = 120;

export const DECISION = { open: "You decide", yours: "You decided", mine: "I decided" };
export const DECIDE_RULE = "Reply about any you want to change. The rest go with my picks.";
export const TAKE_ALL = "Take all my picks";

const decisions = (n: number) => `${n} ${n === 1 ? "decision" : "decisions"}`;
const findings = (n: number) => `${n} ${n === 1 ? "finding" : "findings"}`;

// A headline is at most HEADLINE_MAX characters, so a phrase is kept to about 40.
export const HEADLINE = {
  reading: "Reading the ticket and the code",
  building: (doing: string) => `Building: ${doing.charAt(0).toLowerCase()}${doing.slice(1)}`,
  decide: (n: number, until: string) => `${DECISION.open}: ${decisions(n)} before I build. I'm here until ${until}`,
  decideLater: (n: number) => `${DECISION.open}: ${decisions(n)} before I build. Reply any time`,
  prReady: (phrase: string) => `PR ready: ${phrase}`,
  triaged: (phrase: string) => `Triaged: ${phrase}`,
  answered: "Answered in the thread",
  stopped: "Stopped",
  failed: "Failed. The last message says why",
};

// A time a person reads: HH:MM UTC.
export const utcTime = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

export const decideBody = (lead: string, open: { text: string; why: string }[]): string =>
  paragraphs(lead, open.map((d, i) => `${i + 1}. ${d.text}: ${d.why}`).join("\n"), DECIDE_RULE);

// One plan step for the review station.
export const reviewStep = (r: ReviewEnd): string =>
  r.status === "approved" ? (r.rounds === 1 ? "Review passed first round" : `Review passed after ${r.rounds} rounds`)
    : r.status === "open" ? `Review: ${findings(r.open.length)} left open, listed in the PR`
    : "Review didn't run";

export const reviewOpenNote = (n: number): string =>
  `The review left ${findings(n)} open. ${n === 1 ? "It's" : "They're"} listed in the PR.`;
