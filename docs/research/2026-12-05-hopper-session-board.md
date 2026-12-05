# Research: Hopper's board in a Linear agent session

2026-12-05. Input for redesigning what the Owner sees while Hopper works: the session ("the board"), the thread, and the comments Hopper leaves on a ticket. Follows `2026-12-03-hopper-communication.md` (voice, Linear's surface) and `2026-12-04-hopper-architecture-and-cost.md` (liveness, steering, the spike).

Facts are sourced: a URL, `file:line` in this repo, or a type and field in Linear's GraphQL schema ([`schema.graphql`](https://raw.githubusercontent.com/linear/linear/master/packages/sdk/src/schema.graphql), read 2026-12-05). **[I]** marks an inference. **[M]** marks something observed on our own Linear workspace or runs. **[U]** marks something not confirmed from a primary source or a live check.

Taken as given (design conversation): three modes per ticket (just do it, build and flag, think together); the Owner's-decision test (hard to undo after merge, changes what a person sees beyond the ticket, contradicts or extends a recorded decision, trades security, cost or quota); a 15-minute linger after asking; no plain copy of Cyrus's chronological card; lukewarm on a plain "status board".

## Bottom line

1. **The board is the in-place surfaces; the thread is for hand-offs.** Linear gives an app four things that update in place: the session `summary` (one line, 255 characters), the `plan` (up to 100 entries), the external links, and one ephemeral `thought` or `action`. Everything else is permanent, and `response`, `elicitation` and `error` also become comments in the issue's thread ([best practices](https://linear.app/developers/agent-best-practices); `AgentSessionUpdateInput`; [M] BAZ-177). Every design source agrees on the same split: status at a glance that updates in place, and interruptions only when the person has to act (section 1). Today Hopper inverts it: the in-place surfaces show factory internals (the ticket title again, and the stations Triage / Implement / Push / Pull request), while the thread fills with fixed milestones and long reports.
2. **Most of the text the Owner finds too much is Hopper's own paperwork.** On BAZ-153 the Owner got two *Design Proposal* comments and one *Agent Brief* comment, several hundred words each and largely the same, plus two proposal summaries and a closing report of several hundred more ([M], section 3). On BAZ-177, a one-line function got a brief and a four-section closing report. The brief is a contract between two of Hopper's agents. It doesn't need to sit, unfolded, between the Owner and the ticket.
3. **The milestone `response`s can go.** They exist so that a reply typed during a run reaches the next station (`ARCHITECTURE.md:72`). The spike showed that Linear's web app holds a typed reply with a **Send** button that delivers it at once (`docs/verify-first.md:186`). So the cost of dropping them is one click for a person who wants to interrupt, and the gain is a thread with no "Triage is done and the brief is on the ticket." lines.
4. **`select` fits "think together", one decision per elicitation.** An elicitation carries one `select` with 1 to 100 options of up to 256 characters, a free-text reply still works, and a pick comes back as an ordinary `prompt` (`AgentActivityCreateInput.signalMetadata`, [signals](https://linear.app/developers/agent-signals)). One question per post, with Hopper's pick as the first option and the next question asked during the linger, is the closest the API gets to "1 to 3 at a time, with my pick, as select options". The Owner's real reply on BAZ-153, "1 a, 2 a, 3 agreed, 4 yes, 5 ok", is five decisions typed as one string. By the settled test, at most two of them were the Owner's.
5. **Two schema facts change the failure design.** Entering `error` or `stale` **clears the plan**, and plan updates are ignored while the session is in error (`AgentSession.plan`, `AgentSessionUpdateInput.plan`). So a failure message must make sense on its own, with no checklist beside it. Also, updating only the `summary` "does not acknowledge the session", while other updates "can mark a pending or stale session active" (`AgentSessionUpdateInput`). That makes the summary the one surface Hopper can change while it waits for input without changing the session's state **[I]**.
6. **Proposal: a job card, not a log** (section 5). The summary is a one-line state written as a sentence the Owner can act on ("PR ready, 4 tests pass, nothing to check"). The plan holds the **ticket's** steps in the ticket's words, rewritten with results, plus Hopper's **calls**, split into the Owner's and Hopper's own. The thread holds at most three kinds of post: *your call*, *hand-off*, and *stopped or failed*. The brief becomes one folded comment that Hopper edits in place instead of adding a new one. This makes Hopper's main persona trait, owning the floor but not the decision, visible in the layout. Cyrus's transcript cannot show it.

## 1. What good boards and feeds for background work do

### 1.1 Design guidance

| Source | Rule that matters here |
|---|---|
| Apple HIG, [Live Activities](https://developer.apple.com/design/human-interface-guidelines/live-activities) | "Focus on important information that people need to see at a glance. Your Live Activity doesn't need to display everything." "Update a Live Activity only when new content is available." "Don't use push notifications alongside Live Activities for the same updates." Prefer one Live Activity over several; end it as soon as the task ends, and leave a summary visible for a while. |
| Apple HIG, [Notifications](https://developer.apple.com/design/human-interface-guidelines/notifications) and [Progress indicators](https://developer.apple.com/design/human-interface-guidelines/progress-indicators) | "Avoid sending multiple notifications for the same thing." "Keep progress indicators moving… If a process stalls… provide feedback that helps people understand the problem and what they can do." "Avoid vague terms like loading." |
| GitHub Primer, [Loading](https://primer.style/product/ui-patterns/loading/) | Work over 10 s is a background task with a determinate state. A loading state goes initiated, in progress, succeeded, failed, and the failed stage explains what went wrong and the next step. Use one loading announcement for a group of items, not one per item. |
| Primer, [Notification messaging](https://primer.style/product/ui-patterns/notification-messaging/) | Put a message at the top of the section it concerns, or beside the action it concerns. |
| IBM Carbon, [Notifications](https://carbondesignsystem.com/patterns/notification-pattern/) | "Relevant, Timely, Informative." "Notifications that are too frequent or disruptive create negative experiences." Match how loud a message is to how urgent it is. |
| Carbon, [Status indicators](https://carbondesignsystem.com/patterns/status-indicator-pattern/) | Shape, colour and a text label together, so status reads "at a glance". |
| Atlassian, [Error messages](https://atlassian.design/foundations/content/designing-messages/error-messages) | Say "what has happened and what the consequences are, and what people need to do to move forward." "Most people scan text… Make every word count." |
| Atlassian, [Incident communication](https://www.atlassian.com/incident-management/incident-communication); [Statuspage states](https://support.atlassian.com/statuspage/docs/create-an-incident/) | A small fixed set of states (Investigating, Identified, Monitoring, Resolved). "Always indicate when to expect the next update." One primary channel, with the others pointing to it. |
| Android, [Notifications](https://developer.android.com/design/ui/mobile/guides/home-screen/notifications) | Progress notifications are for user-started work that takes time, and include a cancel action. A parent notification summarises its children. Titles lead with the most important information. |
| GitHub Actions [`::group::`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands), [job summaries](https://github.blog/news-insights/product-news/supercharging-github-actions-with-job-summaries/); Buildkite [annotate](https://buildkite.com/docs/agent/v3/cli-annotate), [log groups](https://buildkite.com/docs/pipelines/configure/managing-log-output) | The log folds into groups. A summary sits above the log, separate from it. Buildkite updates an annotation in place by reusing its `--context`, and opens the last group by default because that is where a failure usually is. |
| [Calm Technology](https://calmtech.com/) | "Require the smallest possible amount of attention." Information should "move easily from the periphery of our attention, to the center, and back." "Give people what they need to solve their problem, and nothing more." |
| NN/g, [Progress indicators](https://www.nngroup.com/articles/progress-indicators/), [Error messages](https://www.nngroup.com/articles/error-message-guidelines/) | A static "Loading…" can't show that something hung. Show the number of steps. Let people stop a long process. Say exactly what went wrong and how to fix it. |
| Linear, [AIG](https://linear.app/developers/aig) | "Silence leads to uncertainty… immediate, but unobtrusive, feedback." Say whether the agent is "thinking, waiting for input, executing, or finished"; humans should "understand what's happening at a glance and, when needed, inspect the underlying reasoning, tool calls". Disengage at once when asked. |
| Linear, [Design for the AI age](https://linear.app/now/design-for-the-ai-age) | Argues for moving "beyond the generic chat format": agent work happens on a workbench where it is reviewed and approved (paraphrase). |

Material Design 3 pages could not be fetched (they render client-side); the Android guidance above stands in for them.

### 1.2 How agent products present the work

**Cyrus**, read from `ceedaragents/cyrus` at commit `6c93902` (2026-11-25). Paths are relative to that repo; permalinks take the form `https://github.com/ceedaragents/cyrus/blob/6c93902fc349e76abf395591a56eb8924bea8aa3/<path>#L<n>`. One function maps Claude Agent SDK messages to Linear activities: `syncEntryToActivitySink`, `packages/edge-worker/src/AgentSessionManager.ts:925-1331`.

| Claude message | Linear activity |
|---|---|
| Init | Thought "Using model: X" (`:541-552`) |
| Assistant text | Held back, then posted as a **permanent thought** when the next message arrives; the last one becomes the final response (`:595-609`, `:639-647`) |
| Tool call | An **ephemeral `action`** `{tool name, parameter}` (`:1221-1252`), then on its result a second, **permanent `action`** with `result` (`:954-1099`). So each tool call leaves a lasting line |
| Tool result formatting | Bash output in a code block; a whole file for Read; a -/+ diff for Edit (`packages/claude-runner/src/formatter.ts:413-570`). **No truncation** |
| TodoWrite | A **permanent thought** drawn as a checklist with emoji (`AgentSessionManager.ts:1136-1152`, `formatter.ts:77-118`) |
| Subagent | A permanent action; its child calls get a "↪ " prefix (`AgentSessionManager.ts:1189-1238`) |
| AskUserQuestion | An `elicitation` with `select`; options are the labels plus "Other". **One question per call**; more are rejected back to the model (`AskUserQuestionHandler.ts:104-113,151-176`) |
| Result | `response`, or `error` when `is_error` (`AgentSessionManager.ts:1280-1293`) |
| A message mid-run | A thought, "I've queued up your message as guidance", then injected into the live stream (`ActivityPoster.ts:349-372`, `EdgeWorker.ts:7834-7865`) |
| Stop with nothing running | A `response` saying so (`EdgeWorker.ts:5240-5247`) |

**Cyrus never calls `agentSessionUpdate`**: no plan, no summary, no external URLs. Its checklist is a stream of thoughts, and PR links appear only in the agent's own text. Its prompt asks for a final "what you accomplished / issues / next steps… make it concise" (`packages/edge-worker/prompt-template.md:109-116`). The result is a chronological transcript. It shows real work and feels alive, but the reader has to rebuild the current state from history, and a long run leaves one permanent line per tool call.

**Others**

| Product | While it works | Questions | The end, and links |
|---|---|---|---|
| Devin ([docs](https://docs.devin.ai/integrations/linear.md)) | A feed of commands, file edits and progress summaries; its todo list is synced to Linear's plan | Follow-ups in the thread; stop "puts Devin to sleep" | PR, web session and skill links added to the session automatically |
| GitHub Copilot ([Linear](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/integrate-cloud-agent-with-linear), [preview](https://github.blog/changelog/2025-10-28-github-copilot-for-linear-available-in-public-preview)) | A "[WIP]" draft PR first, linked on the issue; progress streamed to the activity timeline; title and body kept current. Subagent work is "collapsed by default, with a heads-up display showing what it's working on right now" ([changelog](https://github.blog/changelog/2026-03-19-more-visibility-into-copilot-coding-agent-sessions/)) | On the PR | A review request; the full log stays on GitHub, linked from each commit ([docs](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/track-copilot-sessions)) |
| OpenAI Codex ([docs](https://developers.openai.com/codex/integrations/linear)) | Progress in Activity, plus a chat link "to follow along in more detail" | Setup problems answered in the thread with how to fix them | "A summary and a link to the completed chat" |
| Cursor ([docs](https://cursor.com/docs/integrations/linear.md), [PM interview](https://linear.app/now/how-cursor-integrated-with-linear-for-agents)) | "Thoughts and tools, to-dos." "It's tempting to have it comment whenever it does something, but that can get noisy and fatigue users." Check in periodically on long tasks | A new @mention guides a running agent | Write "like a new hire explaining what they did so the reviewer can quickly decide if it's ready"; PR created automatically |
| Factory ([docs](https://docs.factory.ai/integrations/linear)) | "Progress, actions, and final response"; warns that reasoning and commands are visible to "anyone who can see the issue" | A reply holding only a command such as `!connect` is a control command | PR links taken from the final response and attached to the issue; stop posts "Droid execution stopped" |
| Linear's coding agent ([docs](https://linear.app/docs/linear-cloud-coding-agent.md)) | A session tied to the issue; diffs update live | "You'll be notified when your input is needed" | A draft PR in the Reviews tab, with screenshots or recordings as verification |

What recurs: an instant acknowledgement; detail kept one link away (Codex's chat, Copilot's session log, Cursor's dashboard); the PR as a link, not prose; a to-do list as the progress view; a short final summary written for a reviewer. None of these products separates decisions the agent made from decisions it leaves to the person, and none publishes a layout beyond "show the work".

### 1.3 Principles that recur

1. **Glance first, detail on demand.** One line of state, then progressively more. (Live Activities, AIG, Carbon, job summaries, Buildkite, Android grouping.)
2. **One surface that updates in place, not a growing stream.** (Live Activities, Buildkite `--context`, Statuspage's one channel, Linear's ephemeral activities and whole-array plan.)
3. **Interrupt only when the person must act, and make that interruption loud and specific.** (Apple, Carbon, Calm Tech, Linear: only `elicitation` and `error` ask anything of the person.)
4. **Acknowledge at once, then stay visibly alive, and say when the next update comes.** (AIG, Primer, NN/g, Statuspage.)
5. **A small, fixed set of named states.** (AIG's four, Statuspage's four, Primer's four-stage lifecycle, Linear's plan statuses.)
6. **Show progress as steps in the person's terms.** (NN/g "number of steps", Android segments, Linear plan.)
7. **Present tense while running, past tense with the result when done.** (Linear's `Searching` then `Searched` + result in [agent-interaction](https://linear.app/developers/agent-interaction); Apple's "avoid vague terms".)
8. **Errors say what happened, what it means, and what to do next.** (Atlassian, NN/g, Primer.)
9. **A clear end with a lasting summary.** (Live Activities, Statuspage "Resolved", job summaries.)
10. **The person stays in control: stop, veto, take over.** (AIG, Android, NN/g.)

### 1.4 Anti-patterns

- Repeating the same update in two places, or a notification that duplicates the live surface (Apple). Today: the PR URL is both a session link and a line in the closing text (`src/lines/ship-ticket.ts:218`, `src/voice.ts:102`).
- Too-frequent or disruptive updates (Carbon, Apple).
- Static "still working" text that can't show a hang (NN/g, Apple). Today: `stillWorking()` (`src/voice.ts:51`).
- One announcement per item instead of one for the group (Primer). Today: each spec builder posts its own "The code is done." line (`src/lines/ship-spec/build.ts`, [M] BAZ-180).
- An error that states the problem with no way forward (Atlassian, NN/g).
- Generic chat as the only interface for agent work (Linear).
- Showing more than needed (Calm Tech).
- A permanent line for every tool call, with untruncated results (Cyrus, `formatter.ts:442-499`). Copilot collapses subagent work for the same reason.
- A checklist posted as a stream of thoughts instead of one list that updates in place (Cyrus, `AgentSessionManager.ts:1136-1152`).
- Commenting at every step: "noisy and fatigue users" (Cursor's PM).

## 2. What Linear's Agent API gives an app to draw with

### 2.1 The surfaces

| Surface | How it behaves | Limits | Where it shows |
|---|---|---|---|
| `summary` | The session title. Set by the app, by the session's creator, or generated automatically when null (`AgentSession.summary`, `AgentSessionUpdateInput.summary`) | 1–255 characters, no line breaks. Updating only this field does not acknowledge the session | Session title **[U]** where exactly: the session card, the inbox, or both |
| `plan` | A checklist, replaced whole on every update. Statuses `pending`, `inProgress`, `completed`, `canceled` ([agent-interaction](https://linear.app/developers/agent-interaction#agent-plans), `AgentSessionUpdateInput.plan`) | 1–100 entries; `content` 1–10,000 characters. Null clears it. **Entering `error` or `stale` clears the plan**, and updates are ignored while in error (`AgentSession.plan`). Technology preview | In the session **[U]**: how it renders, and whether `content` renders Markdown |
| External links | Labelled buttons. `externalUrls` replaces the list; `addedExternalUrls` and `removedExternalUrls` edit it. `externalLink` is deprecated ([agent-interaction](https://linear.app/developers/agent-interaction#session-external-url), `AgentSessionUpdateInput`) | HTTP or HTTPS, one entry per URL (`AgentSessionExternalUrlInput`). A PR URL here "will unlock additional features related to pull requests in the future" | The session's **Open** button ([screenshot in the docs](https://linear.app/developers/agent-interaction#session-external-url)); several links' layout **[U]** |
| Ephemeral activity | Only `thought` or `action`. "Displayed temporarily, and will be replaced when the next activity arrives" ([agent-interaction](https://linear.app/developers/agent-interaction#ephemeral-activities)). It is not deleted from the API (`AgentActivity.ephemeral`) | Same as the type's body | In the session; replacement in place **[U]**, not yet seen (`docs/verify-first.md:242`) |
| `thought` | "A progress message from the agent while it works" (`AgentActivityThoughtContent`) | Markdown `body`, up to 250,000 characters (`AgentActivityCreateInput.content`) | In the session; **not** a thread comment ([M]: no thought from BAZ-177 appears in its comments) |
| `action` | `action` (what), `parameter` (target), optional Markdown `result`. The docs show "Searching" without a result, then "Searched" with one ([agent-interaction](https://linear.app/developers/agent-interaction#activity-content-payload)) | `result` up to 250,000 characters | In the session; rendering **[U]** (`docs/verify-first.md:230`) |
| `response` | "Completes the current turn unless the activity has the continue signal" (`AgentActivityResponseContent`) | Markdown body | In the session **and** as a comment in the session's thread ([best practices](https://linear.app/developers/agent-best-practices); [M] BAZ-177, `docs/verify-first.md:72`) |
| `elicitation` | "Publishing it moves the session to awaiting input" (`AgentActivityElicitationContent`). Can carry `select` or `auth` | Markdown body | Session and thread comment, as above |
| `error` | "Puts the session in its error state." Has an optional `reasonCode` (`AgentActivityErrorContent`) | Markdown body | Session and thread comment, as above |
| `prompt` | Written by Linear from a person's message, with an optional `title`; an app cannot publish one (`AgentActivityPromptContent`, `AgentActivityCreateInput`) | | |
| Mentions | A plain Linear URL in Markdown renders as a mention ([agent-interaction](https://linear.app/developers/agent-interaction#sending-agent-activities)) | | Inside activity bodies; not yet seen in Hopper's activities (`docs/verify-first.md:171`) |
| Markdown extras | `+++ Title … +++` folds in an activity body; `- [ ]` renders but can't be ticked ([M] `docs/verify-first.md:169-170`) | | |

### 2.2 Signals, and which way they go

| Signal | Direction | On | Effect |
|---|---|---|---|
| `stop` | Person to agent | `prompt` | Halt at once, then post a final `response` or `error` ([signals](https://linear.app/developers/agent-signals)). The app can't publish it (`AgentActivityCreateInput.signal`). Status `stopping` while pending (`AgentSessionStatus`; [M] `docs/verify-first.md:12`) |
| `continue` | Agent to Linear | `response` | Keeps the turn active while showing the message (`AgentActivityResponseContent`). [M]: status stays `active` and the body still becomes a thread comment (`2026-12-04-hopper-architecture-and-cost.md:239`). Not on the signals page, only in the schema |
| `select` | Agent to person | `elicitation` | Options to pick from; 1–100 options, `value` required, `label` optional, each up to 256 characters. Free text still works and dismisses the options. A pick returns as a normal `prompt`, so "your agent should always involve an LLM when interpreting the prompt". GitHub repository URLs get rich display ([signals](https://linear.app/developers/agent-signals), `AgentActivityCreateInput.signalMetadata`) |
| `auth` | Agent to person | `elicitation` | A temporary account-linking UI with a URL, optionally limited to one `userId`; dismissed by the agent's next activity ([signals](https://linear.app/developers/agent-signals)) |

`AgentActivitySignal` has exactly these four values. Nothing else exists for buttons or approvals.

### 2.3 Session state

States: `pending`, `active`, `awaitingInput`, `complete`, `error`, `stale`, plus `stopping`, which is in the schema but not in the docs' list of six (`AgentSessionStatus`; [agent-interaction](https://linear.app/developers/agent-interaction#session-states)). "Linear tracks session lifecycle automatically based on the last emitted activity" (same page).

| From the last thing that happened | Status |
|---|---|
| Session created, nothing posted yet | `pending`; "unresponsive" after 10 s without a first activity ([best practices](https://linear.app/developers/agent-best-practices)). Setting `externalUrls` also prevents that ([agent-interaction](https://linear.app/developers/agent-interaction#session-external-url)) |
| `thought` or `action` | `active` |
| `response` | `complete` ([M] `2026-12-04-hopper-architecture-and-cost.md:240`), unless `continue` |
| `elicitation` | `awaitingInput` |
| `error` | `error`, and the plan is cleared |
| A person's stop | `stopping` until the agent answers |
| 30 min with no activity | `stale`; recoverable by posting again ([best practices](https://linear.app/developers/agent-best-practices)). The plan is cleared |
| A session update other than the title alone | "can mark a pending or stale session active" (`AgentSessionUpdateInput`). This partly answers the open question in `docs/verify-first.md:243`: a plan update reactivates a stale session. Whether it also resets the 30-minute clock is **[U]** |
| Dismissal | Stops the work and removes the delegate unless another active session needs it (`AgentSession.dismissedAt`) |

`startedAt` and `endedAt` reset on each turn, so "the same session can complete a turn, receive more input, and become active again" (`AgentSession`).

### 2.4 How it reaches the person

- **Thread.** `response`, `elicitation` and `error` become comments under the session's thread ([best practices](https://linear.app/developers/agent-best-practices)). The issue's activity therefore shows exactly what Hopper posts with those three types, plus any top-level comment Hopper writes itself, such as today's brief ([M] BAZ-177, BAZ-153).
- **Several sessions on one ticket.** Each new top-level @mention opens a new session and a new thread, and a person "can't tell which one Hopper is listening to" ([M] `docs/verify-first.md:185`, `2026-12-04-hopper-architecture-and-cost.md:244`). BAZ-153 has three session threads ([M]).
- **Inbox.** The developer docs don't say which activities notify the delegating person **[U]**. Linear's own coding agent says "you'll be notified when your input is needed" ([cloud coding agent](https://linear.app/docs/linear-cloud-coding-agent.md)). Since the three permanent types become comments, the normal comment notifications probably apply **[I]**. An app can receive `AppUserNotification` webhooks for mentions, reactions, new comments and status changes ([best practices](https://linear.app/developers/agent-best-practices)).
- **Held replies.** While the agent's turn is open, Linear's web app holds a typed reply above the input with **Send** and **✕**. A reply sent through the API is delivered at once ([M] `docs/verify-first.md:184-186`).
- **Stop with no listener.** On BAZ-153, a comment "The stop request timed out. You can send another prompt." appeared under Hopper's name about 5 min after the session opened ([M]). Hopper doesn't write that text (`src/voice.ts`), so Linear posted it **[I]**. The worker ignores stop events on purpose (`docs/verify-first.md:29`), which leaves Linear's wording in Hopper's place.
- **Reading back.** "Comments may not be reliable to read from, as they are editable… rely on Agent Activities" ([best practices](https://linear.app/developers/agent-best-practices)). Today the implementer finds its contract by parsing Hopper's own triage comment (`docs/verify-first.md:65-66`).

### 2.5 Cross-check with `docs/verify-first.md`

| Item | Docs or schema | Observed |
|---|---|---|
| `response` with `continue` | Keeps the turn active | Agrees (`2026-12-04-hopper-architecture-and-cost.md:239`) |
| Plain `response` completes | Yes | Agrees (`2026-12-04-hopper-architecture-and-cost.md:240`) |
| Ephemeral `action` replaces itself | Yes | Not yet observed (`:242`) |
| Plan rendering | Not described | Not yet observed (`:241`) |
| Plan update prevents staleness | "Can mark a … stale session active" | Not yet observed (`:243`) |
| `stop` | Final `response` or `error` expected | Agrees (`:12`); status `stopping` observed, not in the docs' list |
| Replies while a turn is open | Not documented for third-party agents | Held in the web app, with Send (`:186`) |
| `+++` folds, `- [ ]` | Not documented | Folds work; boxes can't be ticked (`:169-170`) |

## 3. Hopper today, on real tickets

**BAZ-177, "Add shout(name)"** (just do it; [M], comments read 2026-12-05). The session opened at 13:23:13, and the closing came at 13:24:41, 88 s later. The Owner got:

- one top-level comment: `*Triage note*` and `## Agent Brief`, with seven sections and four acceptance boxes nobody can tick (posted by `src/stations/triage.ts:75`);
- in the thread: "Triage is done and the brief is on the ticket. Moving on to the code." (`src/voice.ts:48`, posted at `src/lines/ship-ticket.ts:132`), then "The code is done and committed. Pushing it and opening the pull request next." (`src/voice.ts:54`, posted at `src/lines/ship-ticket.ts:157`);
- the closing: a lead sentence, **What changed**, **How I checked** (four bullets), **Review**, a `+++ Details` fold, then "Pull request to review: …/pull/22", though the PR is also a session link.

For a one-line function the useful content is two lines: the PR, and `npm test` 4/4.

**BAZ-180, a two-ticket spec** ([M]). The thread got eight comments in 3.5 min. Each of the two builders posted "BAZ-18x: Triage is done and the brief is on the ticket…" and "BAZ-18x: The code is done. It goes into the spec branch when the wave merges." The *Wave notes* comment is a top-level comment of about 250 words addressed to the builder agents ("Do not edit `src/greet.ts`…"), not to the Owner.

**BAZ-153, live progress** (think together; [M]). Three session threads: "@hopper work on it" got "I can't start this yet: Delegate this ticket to me." (since fixed by BAZ-168), then Linear's stop-timeout text, then "@hopper take this" and two "@hopper triage again" comments, posted 0.3 s apart. The ticket holds two `## Design Proposal` comments and one `## Agent Brief`, each restating the same Current behavior, Desired behavior, Key interfaces, Design decisions and Acceptance criteria, with small corrections. The Owner answered five numbered decisions as "1 a, 2 a, 3 agreed, 4 yes, 5 ok". By the settled test, decision 4 ("the ticket requires it") and decision 5 (throttle values) were Hopper's to make. The closing report has five sections, including a **Needs your eyes** list of five items.

Where the repetition comes from: a reply to a proposal runs triage again, which returns `propose` again or `ready` with a new full brief (`prompts/triage.md:19-21`), and each pass posts a new comment (`src/stations/triage.ts:63,75`). Implement is skipped only when the latest triage comment is an `## Agent Brief` (`ARCHITECTURE.md:58`), so the brief has to be re-posted to move on.

## 4. How the persona should shape the board

Traits from `prompts/persona.md` that should become structure, not only wording:

| Trait | Layout consequence |
|---|---|
| "The owner of the floor… not the owner of the decision" (`prompts/persona.md:10`) | Keep two separate lists that never mix: **your calls** (asked, with Hopper's pick) and **my calls** (made, with a reason, open to veto). This is the persona's core claim, and nothing on today's board shows it. |
| "Plainspoken… the fact first" (`:9`) | The summary line is a fact the Owner can act on ("PR ready, nothing to check"), not the ticket title again (`src/lines/ship-ticket.ts:115`). |
| "Candid about risk: one plain line per risk" and "Anything I didn't verify goes on its own line" (`:11,76`) | A fixed **Not checked** line in the hand-off, present only when there is something to say, instead of a "Needs your eyes" section with five bullets. |
| "Progress: one line… where the work is, and nothing I haven't done yet" (`:21`) | Progress lives in the in-place surfaces (summary, plan, the live line), never as permanent posts. |
| "No longer message without more information. Short by default, with the details folded away" (`:79`) | A hard budget per post (section 5.4); detail goes to the PR or behind `+++`. |
| "Acknowledging: what I'll do next and when I'll check back" (`:20`) | The acknowledgement names the mode, because the mode is the contract: "I'll just do this" versus "Two calls here are yours." |
| "Asking: one line, then numbered questions; each question's options, my pick and why" (`:22`) | One `select` elicitation per decision, with the pick first and labelled. |

Where today's fixed text works against a good board:

- `TRIAGED_IMPLEMENTING` and the needs-info and propose closings point the Owner to long documents ("the brief is on the ticket", "The full proposal is on the ticket", `src/voice.ts:48,117,120`). That sends the Owner away from the board to read Hopper's internal contract.
- `TICKET_PLAN` (Triage, Implement, Push, Pull request, `src/voice.ts:59`) shows the factory's stations, so the checklist is the same on every ticket and says nothing about this one. It breaks principle 6 (steps in the person's terms) and the Owner's wish that Hopper adapt to the ticket.
- `stillWorking()` ("Still working, 20 minutes in.", `src/voice.ts:51`) is the static indicator NN/g warns about. The persona's own sample adds the state of the work ("The parser change is in and the tests are next.", `prompts/persona.md:38`).
- The milestones `IMPLEMENTED` and `BUILT_FOR_WAVE` (`src/voice.ts:54-55`) are permanent comments that are out of date within a minute.
- The done closing repeats the PR body (What changed, How I checked, Review) and the PR link (`src/voice.ts:102,110`). The PR is where the Owner reviews; Linear needs the outcome and anything for them to check.
- "Reply with answers and I'll triage again" (`src/voice.ts:120`) uses a station name. The Owner shouldn't need to know that triage is a step.
- The spec builder prefix (`src/progress.ts:79-81`) turns a per-ticket milestone into one comment per ticket per step.

## 5. Proposal: the job card

### 5.1 The frame

A shift lead keeps a **job card** on the board and walks over only when they need you or when the job is done. The card is always current. Nobody reads it top to bottom as a history. Its parts map one to one onto Linear's in-place surfaces:

| Card part | Linear surface | Content |
|---|---|---|
| **Headline** | `summary` | One sentence of current state, written for the Owner, rewritten whenever the state changes: "Building: shout(name) on top of greet()", "PR ready: 4 tests pass, nothing to check", "Your call (1 of 2): where replies wait". No ticket title (the issue already shows it) |
| **Steps** | `plan`, first entries | The ticket's own steps in its words, taken from the brief, at most about 6. Each is rewritten in the past tense with its result when it completes ("`shout()` added to `src/greet.ts`, built on `greet()`"). The factory's stations never appear |
| **Calls** | `plan`, last entries | One entry per call. *Yours:* "Your call: per account or per IP? I'd go per account", `inProgress` while asked, rewritten with the answer once given. *Mine (flag):* "My call: limits stored in Redis, flagged in the PR", `completed`. Routine calls aren't listed |
| **Now** | one ephemeral `action` | Today's live line (`src/progress.ts:142-156`), unchanged. It is the only thing that moves while Hopper works |
| **Links** | `externalUrls` | Pull request (as soon as a draft exists), then Run. Nothing else |
| **The brief** | One top-level comment, **edited in place** | A one-line lead ("What I'm building and how, for my own agents. Folded."), then the brief in `+++ Brief`. A later triage pass edits this comment and adds a line at the top saying what changed, instead of posting a new one. Hopper could later move it to a place it reads more reliably, such as activities or the branch ([best practices](https://linear.app/developers/agent-best-practices)) |

The thread, which is the only part that notifies **[I]**, carries three kinds of post and nothing else:

1. **Your call**: an `elicitation` with `select`, one decision per post.
2. **Hand-off**: one `response` when the job ends: what the Owner gets, what to check if anything, and the PR.
3. **Stopped or failed**: one `response` (stopped) or `error` (failed) that makes sense on its own, because `error` clears the plan.

The acknowledgement is an ephemeral `thought` within 10 s, so it satisfies Linear's timing and the AIG without leaving a permanent line. The station milestones go away (finding 3).

### 5.2 By mode

| | Just do it | Build and flag | Think together |
|---|---|---|---|
| Acknowledgement (ephemeral) | "On it. Small and clear, so I'll just do it." | "On it. I'll build this and flag the calls worth a veto in the PR." | "This one has calls that are yours. Reading first, then I'll bring them to you one at a time." |
| Headline while working | "Building: …" | "Building: … (2 calls to flag so far)" | "Reading the code: worker, `watch.ts`, the spike" |
| Steps | Ticket steps | Ticket steps | "Read …" steps, then the build steps once the calls are settled |
| Calls in the plan | None | "My call: …" entries, `completed` | "Your call: …" entries, one `inProgress`, the rest `pending` |
| Thread | Hand-off only | Hand-off, which lists the flagged calls in one line each and says they are also in the PR | One *your call* post at a time; after the last answer, the build continues as build and flag; then the hand-off |
| Brief comment | Not posted: the brief goes in the PR body's fold (`src/pr-body.ts`) **[I]** | Folded comment | Folded comment, edited after each answer |
| While waiting (15-minute linger) | n/a | n/a | Headline: "Your call (1 of 2). I'm here until 15:10." Only the summary changes, so the state stays `awaitingInput` **[I]**. After the job ends: "Your call (1 of 2). Reply any time; I'll pick it up in about a minute." |

Stopped: headline "Stopped. Nothing was pushed.", unfinished steps `canceled`, and one `response`: "I've stopped. Nothing reached GitHub. Delegate it to me again to restart." The worker should also answer a stop when no run is listening, so Linear's timeout text never speaks for Hopper (section 2.4).

Failed: one `error` that stands alone, because the plan is cleared: "I couldn't push the commits, so nothing reached GitHub. The tests passed before that. Reply and I'll try again." The run link stays in the session links (`src/voice.ts:105-106` already orders it this way). Whether the summary survives the error state is **[U]**.

### 5.3 Sketches

**(a) Just do it: BAZ-177 "Add shout(name)"**, after 90 s.

```
Session ─ PR ready: shout(name) works, 4 tests pass, nothing to check     [Pull request] [Run]
  ✓ shout(name) added to src/greet.ts, built on greet() as ADR 0001 says
  ✓ Tests for shout("Amit") and shout(): npm test 4 of 4
  ✓ Typecheck and build clean; review passed first time
  (live line while working: "Running  npm test", replaced in place)

Thread
  hopper · PR #22 is up: shout(name) returns greet(name) in upper case, default "world".
           npm test passes 4 of 4. Nothing needs your eyes.
```

Compared with today: there is no brief comment, no milestone comments, and the hand-off goes from about 150 words to 25.

**(b) Build and flag: "Rate-limit /login"** (the persona's own example, `prompts/persona.md:42,45`), mid-run, then done.

```
Session ─ Building: login rate limit (2 calls to flag so far)               [Pull request (draft)] [Run]
  ✓ Limit added to POST /login: 5 tries a minute
  ● Tests for the limit and the reset                ← inProgress
  ○ Error page copy for a blocked login
  ✓ My call: per account, not per IP. The route already loads the account; flagged in the PR
  ✓ My call: counter in the existing Redis, with no new store; flagged in the PR
  (live: "Editing  src/routes/login.test.ts")

Thread (at the end only)
  hopper · PR #31 is up: logins are limited to 5 tries a minute per account. npm test passes 212 of 212.
           Two calls are worth a veto, flagged on their lines in the PR: per account, not per IP; the counter in Redis.
           Not checked: behaviour under load.
```

**(c) Think together: "Let a reply reach a running job"** (BAZ-154), waiting on the first call.

```
Session ─ Your call (1 of 2): where a reply waits. I'm here until 15:10      [Run]
  ✓ Read the worker, watch.ts and the spike results
  ● Your call: where a reply waits while a job runs. I'd poll Linear from the job
  ○ Your call: what happens to a reply sent after a stop
  ○ Build it

Thread
  hopper · Call 1 of 2: where should a reply wait while a job runs?
           I'd have the job poll the session, because it adds nothing to set up and the spike saw replies
           arrive in 0.2 s. A Durable Object in the worker answers faster but adds state that every factory
           has to run. This one is yours because it changes what every factory has to set up.
           [ Poll from the job (my pick) ]  [ Durable Object in the worker ]  [ Take all my picks ]
```

A pick arrives as a `prompt`. During the linger, the resumed session posts call 2 within seconds. After the last call it builds, as in (b). "Take all my picks" is an option on the first call, so an Owner who agrees can settle every call with one click.

### 5.4 Budgets

The persona already asks for short posts (`prompts/persona.md:79`). Hard limits make that testable in `test/voice.test.ts` **[I]**:

- Headline: one sentence, at most about 80 characters, so it fits a narrow card **[U]** (the field allows 255).
- A plan entry: one line, at most about 120 characters. At most 6 steps and 5 calls.
- Hand-off: at most 3 short paragraphs and no headings. The checks, review and details live in the PR.
- *Your call*: the question, the pick and why, the alternative and its cost, and why it's the Owner's call. Five sentences at most.

### 5.5 Why this fits this Owner better than Cyrus's log

Cyrus's card is a transcript: each tool call and thought appears in order, and the reader reconstructs the state from history (see section 1.2). It is honest and alive, but it is built for watching. This Owner wants to close the laptop: work in Linear and GitHub PRs only, a colleague who seems active, involvement in architecture without slow grilling.

- **Closed laptop.** The card's state is current whenever the Owner looks, and only the three thread posts notify. A transcript makes them scroll; the card makes them glance (principles 1–3).
- **Linear and PRs only.** Flagged calls live where the veto happens: in the PR, on their lines. Linear carries the outcome and the calls, not a copy of the PR body.
- **An active colleague.** The headline is rewritten in Hopper's voice as the state changes, and the live line keeps moving. "Your call (1 of 2). I'm here until 15:10." reads as a person waiting at the desk, without pretending to be one (AIG). The board also changes shape with the ticket: its steps and calls come from that ticket, not from a fixed station list.
- **Architecture without slow grilling.** Only decisions that pass the Owner's test are asked, one at a time, each answerable with a click, while Hopper is still there. Everything else is a listed call the Owner can veto later. BAZ-153's five-question reply becomes two clicks.
- **Distinctly Hopper.** The split between *your calls* and *my calls* puts the persona's central rule in the layout. No other agent in section 1.2 shows who decided what.

## 6. Alternatives

| | A. Job card (section 5) | B. Decision ledger | C. PR first |
|---|---|---|---|
| Frame | Current state in place; the thread holds hand-offs | The thread is a record of calls: each permanent post is a decision, made or asked; progress is ephemeral only | Linear shows only the acknowledgement, the links, the questions and a one-line hand-off. A draft PR opens early and its body is the live checklist, updated in place, as with Copilot (section 1.2) |
| Good at | Glance and closed laptop; adapts to the ticket | An audit trail for architecture tickets; reads well months later | One place for a code reviewer; the PR is already where the Owner works |
| Weak at | Relies on plan rendering and the summary, both unverified and in preview; the plan is cleared on error | More permanent posts in build-and-flag mode, so more notifications **[I]** | A think-together call comes before any code, so it can't live in a PR; a draft PR for every ticket adds noise in GitHub; the Linear session looks idle |
| Depends on | Plan and summary rendering (section 7) | Thread comment notifications | PR body edits, CI on a draft |

**Pick A, and take from B the rule that each call is one line with its reason.** Activities can't be edited once posted (`agentActivityCreate` is the only write; no update mutation exists in the schema). So if the plan renders poorly, the fallback is B: the calls go in the thread as a ledger, and the headline stays in the summary. From C, take one part: add the PR link as soon as a draft exists.

## 7. Open questions that need a live check in Linear

In the order they decide things:

1. **How the plan renders**, in the issue's session panel and on the session card: does `content` render Markdown or inline code, how do 10 entries look, and how do `canceled` entries look? (`docs/verify-first.md:241`.) If entries can't hold a sentence and a result, the card's steps and calls fall back to option B.
2. **Where the `summary` shows**: the session card, the session header, the inbox, the issue's activity? How many characters fit before it's cut? Does it survive `error` and `complete`?
3. **Does a `summary` update during `awaitingInput` leave the state alone**, as the schema implies? And does a plan update flip `awaitingInput` back to `active`?
4. **Which activities notify the delegating person in the inbox** (`response`, `elicitation`, `error`; and a thought, or an action?), and what the notification text shows (the body's first line, or the summary?).
5. **`select` in practice**: how options render (buttons or a list), whether a long label is cut, whether the pick's `prompt` carries the `value` or the `label`, and what happens to the options after the next agent activity.
6. **The ephemeral live line** replaces itself in place (`docs/verify-first.md:242`), and whether a permanent `action` with a `result` is quiet enough to use for a call.
7. **Editing a comment in place**: does editing the brief comment notify anyone, and does Linear show "edited"? This decides whether the edit-in-place brief is calm.
8. **Without milestone `response`s**, is the held reply's **Send** button obvious enough, on web and on mobile? (Mobile is untested.)
9. **Error clears the plan**: confirm on screen, and check whether the error body alone reads well.
10. **A stop when no run is listening**: does a `response` from the worker replace Linear's "The stop request timed out" text?
