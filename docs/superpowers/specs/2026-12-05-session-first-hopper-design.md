# Session-first Hopper: one colleague per ticket, a job card, and a decision ledger

Status: approved by Amit Baz on 2026-12-05. Items marked **[call]** are Claude's proposals, made where the conversation left a choice open. Everything else Amit decided in conversation or is a documented fact. Research behind it: [the board research](../../research/2026-12-05-hopper-session-board.md) and [the session continuity research](../../research/2026-12-05-session-continuity.md). It builds on [the factory architecture](2026-12-03-factory-architecture-design.md) and [the voice design](2026-12-03-hopper-voice-design.md), and changes parts of both for single tickets.

## Intent

Hopper exists so Amit can hand work to an AI colleague from Linear (GitHub later) and stop running agents on his laptop. Three outcomes matter: the laptop can be closed, he works in only two places (Linear and GitHub PRs), and the colleague is active and collaborates instead of behaving like a batch job. It is free and open source: anyone runs their own factory on their own Claude subscription, and nobody pays for or operates a server.

Today Hopper falls short of that. On real tickets it posts too much unorganized text, triages again on every reply, doesn't feel alive, and treats every ticket the same way. BAZ-153 shows all of it: three full design documents of several hundred words each before any code, two decision lists, and a long closing report. BAZ-177, a one-line function, got an eight-section brief and a four-section report.

The cause is architectural. Hopper is a pipeline of separate agents (triage, implement) that hand work to each other through Linear comments. Every reply starts a fresh GitHub Actions job that remembers nothing, so it rebuilds context from what's written in Linear and runs triage again. Agent-to-agent paperwork ends up where the person reads, and the agent's own reasoning never does.

This design makes the conversation the product. For a single ticket, one working agent session reads, decides, asks when it has to, and builds. Its state is shown as a job card that updates in place, not as a log. A short decision ledger records who decided what. A reply reaches the same colleague: the live session within a 15-minute linger, and after that a fresh start from the ticket's record (A), later upgraded to resuming the saved conversation (B).

GitHub Actions stays. It is what makes Hopper different from Cyrus's free self-hosted option: on a public repo, nobody keeps a machine, tunnel or process running ([the continuity research](../../research/2026-12-05-session-continuity.md) §6; Cyrus's README asks for a persistent process and a tunnel).

## Goals

1. A request in Amit's own words decides what Hopper does: triage only, implement, or discuss.
2. Hopper notifies only for a round of decisions that are Amit's, the hand-off, and a failure. A just-do-it or build-and-flag ticket notifies once (the hand-off), or twice if it fails. A think-together ticket adds one notification per round of decisions, plus one per answer to a question Amit asked in his reply.
3. Nothing that reads like an internal hand-off document reaches Amit unfolded.
4. A reply never re-runs triage. Within the linger it reaches the live session in seconds. After it, a new job continues from the record without re-deciding what was settled.
5. Architecture-level decisions involve Amit without a slow question-and-answer session: only decisions that are his, in one round, each with Hopper's pick. One click accepts them all, and a reply in words changes any subset.
6. The board adapts to the ticket: its steps come from the ticket, not from a fixed station list.

## Non-goals (this round)

- Specs (`ship-spec`, multi-ticket waves). They keep today's behaviour, including the triage station and its comments. They get the job card in a later round, once the single-ticket version is proven.
- Research tickets, codebase questions outside a ticket, and GitHub as an intake.
- Steering the agent mid-run with a hook inbox (BAZ-154, BAZ-155). A reply typed mid-run reaches Hopper when the person presses Linear's Send button, or at the next question or hand-off. **[call]** Such a reply is never dropped: the run it queues handles it as a follow-up once the current run ends (for example, a change to the PR the run just opened). It skips only replies an earlier run already consumed (see Continuity).
- A paid or hosted Hopper.

## Anti-goals (a failure even if it works)

- Hopper notifies beyond the budget in Goals 2, for example a status line, a station milestone, or a ledger edit.
- An agent-to-agent document reaches the person unfolded.
- A factory needs a server, a tunnel, or a new secret.
- The trust model weakens: secrets, the public run log, or untrusted ticket text (`CLAUDE.md`, Invariants).

## Constraints

- **The trust model in `CLAUDE.md` holds unchanged.** Logs carry fixed step names and error classes only. Anything an agent wrote goes to the Linear session, redacted on the host with the values from `src/secrets.ts`. Prompts are passed inline. Child processes use argument arrays.
- **Linear's Agent API is what we can draw with** ([board research](../../research/2026-12-05-hopper-session-board.md) §2). Four surfaces update in place: the session `summary` (one line, 255 characters), the `plan` checklist (up to 100 entries, replaced whole), external links, and one ephemeral `thought` or `action`. Every `response`, `elicitation` and `error` is permanent and also becomes a comment in the ticket's thread. An `error` or a stale session clears the plan. `select` on an elicitation carries 1 to 100 options of up to 256 characters, and a free-text reply still works.
- **A GitHub Actions job is the runtime.** It starts with no memory. `run.yml` queues runs per ticket (`factory-${issueId}`), so a job that lingers holds up only its own ticket. A run can last at most about 340 minutes.
- **Claude Code inside the job's one `bwrap()` sandbox.** A session resumes inside the live sandbox in about 2 seconds (`docs/verify-first.md`, conversation spike).
- **The worker has no model.** It runs in Cloudflare with web standards only and has no Claude credential. It can't classify a request's intent, so intent is read in the job.

## Approaches considered

The fork was how one conversation survives once its job has ended.

- **A. Fresh start from the record.** A new job starts a new agent with the ticket, the decision ledger (decisions plus the folded brief) and the session thread, and continues without a triage pass. Nothing new is stored, so security is unchanged. It costs a few minutes of re-reading the code, and its quality depends on the ledger.
- **B. Resume the saved conversation.** At the end of a job Hopper reads the Claude Code transcript out through the sandbox, redacts it, encrypts and authenticates it with a key derived from `LINEAR_CLIENT_SECRET`, and stores it as a file on the Linear ticket. The next job restores it and resumes. Anthropic documents this path for CI workers. A resume within Claude Code's 1-hour cache costs almost nothing. After that, the first turn costs about what A spends re-reading. The costs are new security work (tampering a saved transcript steers the agent, measured), a dependence on Claude Code's internal file format, and Linear Free's 10 MB upload cap ([continuity research](../../research/2026-12-05-session-continuity.md) bottom line, §7–9).
- **Dropped:** staying in the job until Amit answers (GitHub's time cap still needs A or B, and it burns minutes on private repos), and a process that keeps running, as Cyrus does (it needs a machine per factory, which is an anti-goal).

**Chosen: A and B in one design, built in that order.** A is needed anyway as B's fallback. A spike on real tickets decides whether B ships: it compares context size, cost and answer quality on the same follow-up. The 15-minute linger covers the case where Amit is at his desk.

For the board, three frames were compared ([board research](../../research/2026-12-05-hopper-session-board.md) §6): a job card, a decision ledger in the thread, and the PR as the main board. **Chosen: the job card, plus a decision ledger kept in one comment that Hopper edits in place.** A copy of Cyrus's chronological log was rejected.

## How a request becomes work

What decides what Hopper does, in order:

1. **The person's words.** If the mention or reply asks for something, Hopper does that.
   - **"triage this"**: triage only. Hopper reads the ticket and gives a verdict: build it, won't do, needs information, or needs a person. It records the decisions that are Amit's and the folded brief in the ledger, moves the ticket out of Triage, and stops. No code.
   - **"implement this"** (or "build this", "go"): build. Amit has said to go, so decisions that would be his are made by Hopper and flagged as "I decided" lines in the hand-off and in the PR, instead of asked.
   - **"what do you think, what are the trade-offs?"**: discuss. Hopper answers in the thread with the options, what each trades off, and its pick. No code. The ticket's state doesn't move. Decisions settled in the discussion go into the ledger.
2. **The ticket's state.** A plain delegation on a ticket in **Triage** means triage only, because the team hasn't accepted the work yet. **The `design` label is removed entirely**, for tickets and specs: asking in words ("show me the design first") replaces it. Its handling in code (`hasDesignLabel`, `designLabelId`, and the label removal in `src/stations/triage.ts`) and its mentions in `docs/setup.md` and the README go.
3. **Hopper's judgment.** Otherwise Hopper picks a mode:
   - **Just do it**: nothing on the ticket is Amit's to decide. Build, and ask only if truly stuck.
   - **Build and flag**: some decisions would have been Amit's, but the ticket or an earlier decision already settles them, or they can be made and vetoed in review. Build and flag them.
   - **Think together**: a decision that is Amit's is still open. Ask about only those, in one round (see the thread's first kind of post), then continue as build and flag.

**A decision is Amit's when any of these holds:** it is hard to undo after merge (data shapes, stored state, public interfaces, contracts with outside services); it changes what a person sees beyond what the ticket asks; it goes against or extends something written down (`CLAUDE.md` invariants, specs, ADRs); or it trades away security, cost or quota. Everything else is Hopper's: internal structure, naming, tests, tunable values.

The agent reads intent, because the worker has no model. **[call]** The ticket moves to In Progress (today's lock) only when Hopper starts changing code. Triage-only and discuss runs don't move it, except that a triage verdict moves it out of Triage as today. **[call]** Hopper stays the delegate after a discussion, so a follow-up reply still meets the worker's start conditions.

## The working session

For single tickets, the triage and implement stations merge into one **working session**: one Claude Code session per job, with its own prompt (replacing `prompts/triage.md` and `prompts/implement.md` for `ship-ticket`). It reads the request and the ticket, picks what to do as above, asks when it must, and builds. It returns one typed result. The result can be: a discussion answer, a triage verdict, open decisions with their options and pick, a finished build (summary, decisions made, checks run), stopped, or failed. No brief passes between agents.

- **The reviewer and the PR writer stay separate stations** (`src/stations/review.ts`, `src/stations/pr.ts`), with today's budgets. **[call]** A review fix round resumes the working session inside the live sandbox, instead of starting a new implement agent, so the fix comes from the agent that wrote the code.
- **`ship-spec` keeps the triage and implement stations** as they are. The shared modules (`progress.ts`, `voice.ts`, the review loop) keep working for specs.
- **The persona** (`prompts/persona.md`) stays the voice and gains the board's budgets (below).

## The job card

The board shows current state in place. Nobody has to read it top to bottom as a history. Each part maps to a Linear surface:

| Part | Linear surface | Content |
|---|---|---|
| **Headline** | session `summary` | One sentence of current state, written for Amit and rewritten when the state changes: "Building: shout(name) on top of greet()", "You decide: 2 decisions before I build. I'm here until 15:10", "PR ready: 4 tests pass, nothing to check". It never repeats the ticket title. |
| **Steps** | `plan`, first entries | The ticket's own steps in its words, at most about 6, each rewritten in the past tense with its result when done ("shout() added to src/greet.ts, built on greet()"). Hopper's stations never appear as steps. Review and PR outcomes show as results ("Review passed first round"). |
| **Decisions** | `plan`, last entries | **You decide:** an open decision of Amit's, with Hopper's pick (`inProgress` while asked, `pending` if queued). **You decided:** rewritten with his answer (`completed`). **I decided:** a decision Hopper made that would have been Amit's, flagged in the PR (`completed`). Routine choices are never listed. At most 5. |
| **Now** | one ephemeral `action` | Today's live line (`src/progress.ts`): what the agent is doing right now. |
| **Links** | external URLs | Pull request (when it opens at the end of the run, as today), then Run. **[call]** No early draft PR: it would push unreviewed work and run CI on it, and add noise in GitHub. |

**[call]** The steps come from the agent's own to-do list: Claude Code's `TodoWrite` calls already reach `progress.live()` through the stream. The working prompt asks the agent to write its to-dos as the ticket's steps and to rewrite finished ones with their result. The host maps them to plan entries and appends the decision entries. The headline comes from fixed `voice.ts` frames ("Building:", "You decide:", "PR ready:") followed by a short phrase the agent supplies.

**The thread** carries only three kinds of post:

1. **You decide**: one `elicitation` per round, listing every open decision of Amit's (at most 5), numbered, each in one line: Hopper's pick and why. It ends with the rule, printed in the post: "Reply about any you want to change. The rest go with my picks." It carries one `select` option, **Take all my picks**. Any subset is changed in words ("2: keep them", "why not a Durable Object for 1?"). Decisions the reply doesn't mention take Hopper's pick, answers are applied, and a question in the reply is answered before Hopper builds; each such answer is one more post. Per-decision buttons were rejected because buttons can only offer fixed combinations, not any subset.
2. **Hand-off**: one `response` when the work ends. It says what changed in one sentence, anything not checked, the decisions Hopper made (one line each, without the reason, which stays in the PR and the ledger), and last "Ready for review" with the PR. The agent's part is at most 300 characters, enforced by the result schema. Just before it, each check the agent ran is posted as a permanent `action` row with its `result` ("Ran `npm test`: 41 passed"), as Cyrus's card shows them (BAZ-194). Review and details live in the PR body.
3. **Stopped or failed**: one `response` (stopped) or `error` (failed) that makes sense on its own, because an `error` clears the plan. It says what happened, what is safe, and the next step.

A discussion answer is a fourth kind, used only in discuss mode.

The acknowledgement is an ephemeral `thought`, so it leaves no permanent line. **The station milestone responses go away** ("Triage is done and the brief is on the ticket…", "The code is done and committed…"). A reply typed mid-run waits in Linear's web app with a Send button that delivers it at once (`docs/verify-first.md`, conversation spike).

**Budgets**, checked in `test/voice.test.ts` for fixed text and stated in the persona for agent text: headline one sentence, about 80 characters; a plan entry one line, about 120 characters; a hand-off at most three short paragraphs with no headings; a "You decide" post one lead line, one line per decision (at most 5), and the rule line.

Sketch, BAZ-177 finished:

```
PR ready: shout(name) works, 4 tests pass, nothing to check        [Pull request] [Run]
  ✓ shout(name) added to src/greet.ts, built on greet() as ADR 0001 says
  ✓ Tests for shout("Amit") and shout(): npm test 4 of 4
  ✓ Typecheck and build clean; review passed first round

Thread
  hopper · PR #22 is up: shout(name) returns greet(name) in upper case, default "world".
           npm test passes 4 of 4. Nothing needs your eyes.
```

Sketch, think together, waiting on Amit:

```
You decide: 2 decisions before I build. I'm here until 15:10 [Run]
  ✓ Read the worker, watch.ts and the spike results
  ● You decide: where a reply waits while a job runs. I'd poll Linear from the job
  ○ You decide: what happens to a reply sent after a stop
  ○ Build it

Thread
  hopper · 2 decisions are yours before I build. My picks:
           1. Poll the session from the job, not a Durable Object: nothing new for a factory to set up
           2. Drop a reply sent after a stop: a restart is a new conversation
           Reply about any you want to change. The rest go with my picks.
           [Take all my picks]
```

## The decision ledger

- **On the ticket, always.** One top-level comment that Hopper edits in place rather than re-posting. At the top are the decisions (You decided / I decided), each one line: the decision, who made it, why, and where it lives (a PR line or a repo document). Below them, folded under `+++`, is the brief the working session uses to restart (approach A). A ticket with no such decisions and no restart need gets no ledger comment.
- **In the repo, the repo's way.** Hopper follows whatever convention the repo already has for recording decisions, learned from `CLAUDE.md`/`AGENTS.md` and existing records: ADRs if it keeps ADRs, specs if it keeps specs. A decision that belongs there lands in the same PR. If the repo has no convention, the ticket is the only record. Hopper never creates a new folder or format.
- **When it is written.** **[call]** Only when a job pauses or ends (a question whose linger is over, a stop, a failure, a hand-off), never mid-run. Those moments already notify, so the ledger adds no extra interruption. It is created the first time one is needed, and edited after that.
- **Not a notification of its own.** An edit must not notify. If live testing shows an edit does notify, the folded brief moves to one permanent, folded `thought` in the session: thoughts are not thread comments and don't notify. The ledger comment is then written only at the hand-off. Approach A reads whichever of the two exists.
- **Today's triage comments** (`*Triage note*`, `## Agent Brief`, `## Design Proposal`) are no longer posted for single tickets. **[call]** Tickets already in flight that carry an old brief are read as context, as triage reads a prior brief today.

## Continuity

- **Linger.** After posting a "You decide" question, the job keeps the sandbox and session alive for 15 minutes, set per factory **[call: an input in `templates/factory.yml`, default 15]**. It polls the session for Amit's reply **[call: every 5 s]**. A reply resumes the same session, and the headline says "I'm here until 15:10". When the linger ends, the headline changes to "Reply any time; I'll pick it up in about a minute", and the job ends.
- **Duplicate runs.** A reply during the linger also makes the worker dispatch a run, which queues behind the lingering job. That run must recognize the reply was already handled and skip. **[call]** "Handled" is keyed on the session's prompt activities, not on state history: each run records the newest prompt it consumed, and a queued run whose request is no newer skips. `leftStartedAfter` can't do this, because triage-only, discuss and question runs never enter In Progress.
- **A: fresh start (built first).** A reply after the job ended starts a new job. Its working session gets the ticket, the ledger with its folded brief, and the session thread, and is told that recorded decisions are settled. It never runs a triage pass.
- **B: resume (built second, gated by a spike).** As in [the continuity research](../../research/2026-12-05-session-continuity.md) §7:
  - Read the transcript out through `sandbox.exec`, never through sandcastle's capture or resume, and only after `onSandboxReady` on the way back in.
  - Compact it while the cache is warm if it is large.
  - Redact it with `redactor()`, then encrypt it with AES-256-GCM under a key derived from `LINEAR_CLIENT_SECRET` (the sandbox never sees that key), bound to the ticket and a sequence number.
  - Upload it to Linear. Restore the recorded Claude Code version when resuming.
  - Re-send Amit's reply as fetched from Linear, so the authoritative turn comes from the host.
  - Any failure falls back to A silently: one fixed step name in the log and one `thought` in the session.
  - Delete stored transcripts when the ticket is Done or Canceled.

  B ships only if spike 1 in the research (§11) shows it is worth it.

## What changes where (orientation, not a plan)

- `src/lines/ship-ticket.ts`: intent, then the working session, the review loop and PR. The plan checklist is no longer fixed stations.
- A new working station and prompt for single tickets. `src/stations/triage.ts` and `implement.ts` remain for `ship-spec`.
- `src/progress.ts`: headline, plan from to-dos plus decisions, no milestones. `src/voice.ts`: the new frames, with milestone text removed for tickets.
- `src/agent-session.ts`: `select` on elicitations. `src/linear.ts`: update a comment in place.
- The linger and its reply poll, near `src/watch.ts`. Later, for B, a session store as in the research.
- Docs: `ARCHITECTURE.md`, `GLOSSARY.md` (job card, ledger, mode, linger), `docs/setup.md` (the linger input), `docs/verify-first.md` (the live checks below).

## Testing and verification

- Unit tests with injected dependencies, as today (`CLAUDE.md`, Commands). They cover the intent order, each mode's card and thread posts, the three-notification budget, the ledger edit-in-place, the linger and duplicate-run skip, the fallback paths, and no change for `ship-spec`.
- **Live checks first** (board research §7), before building on them: how the plan renders (Markdown in entries, ten entries, canceled entries); where the summary shows and whether it survives `error` and `complete`; whether a summary update during `awaitingInput` leaves the state alone; which activities notify; how `select` renders and what the pick returns; whether a comment edit notifies. If the plan renders poorly, the fallback is the ledger in the thread, with the headline still in the summary.
- An e2e scenario per mode on `sandcastle-dummy` (`npm run e2e`), plus one reply after the linger.
- For B, the research's spike list (§11), in its order.

## Left to the builder

The working prompt's wording, inside the persona and the budgets. The result schema's exact shape. How the poll and the lock interact. How the review step's outcome appears in the plan. Module names. How to split the work into PRs. That the decision rule above is how intent and mode are chosen is fixed; how the prompt teaches it is not.
