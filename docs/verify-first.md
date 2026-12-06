# Verify first

Each item could change the design, so each is proven before the rest is built (see the design spec).

| # | Item | Result |
|---|------|--------|
| 1 | With client credentials as the only installation, delegating opens a session and sends the webhook. | **pass** — after only a client-credentials token request, the app could be chosen as delegate; creating a ticket delegated to it sent `AgentSessionEvent` `created` (status `pending`, `issueId` and `commentId` set, `sourceCommentId` empty) |
| 2 | `bwrap()` works on a GitHub-hosted Ubuntu runner. | **pass** — [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46750700140), `ubuntu-latest`, with the AppArmor profile |
| 3 | In that sandbox, the skills installed by the hook are found and `/implement` expands in a headless run. | **pass** — [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46750700140): skills installed by the hook; the agent quoted the first sentence of `/implement` and made one commit |
| 4 | The whole worker path fits in 5 seconds. | **pass on one run** — 1766 ms for token, ticket query, GitHub installation, token, dispatch and activity. Cold start unconfirmed; to be re-measured in Task 9 |
| 5 | A PR opened with `GITHUB_TOKEN` from the reusable workflow holds its CI for approval, and the delegating person can review it. | **pass** — [PR 1](https://github.com/amitbaz/sandcastle-dummy/pull/1) by `github-actions[bot]`: CI was held as `action_required`, ran after approval ([run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46750989215)), and the delegating person's approving review was accepted |
| 6 | Linear shows a stop or dismissal on the session in a way the script can read. | **pass for stop** — `prompted` event with `agentActivity.signal: "stop"`; `agentSession.status` is `stopping`, and the last prompt activity has `signal: "stop"`. **Dismissal not tested**: the schema has `dismissedAt`, and says dismissal removes the delegate (read, not observed). To be observed in Task 9 |

Also seen: `job.workflow_repository` / `job.workflow_sha` check out the factory itself; an invalid Claude token fails the run within seconds with a 401.

A label typed as `repo:owner/name` is stored as a group: `{ name: "owner/name", parent: { name: "repo" } }`.

## End to end, with real tickets

| Situation | Result |
|---|---|
| Missing `ready-for-agent`, then added and replied | **pass** — the session asked for the label; the reply started a run |
| Finished | **pass** — [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46764448071), [PR 2](https://github.com/amitbaz/sandcastle-dummy/pull/2) by `github-actions[bot]`, ticket In Review, 👀, closing message |
| Changes asked for on an open PR | **pass** — [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46765166321) added a commit to PR 2, no new PR |
| Blocking question, then answered | **pass** — [blocked](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46765618567), then [answered](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46765853512) with PR 3 |
| Stop mid-run | **partly** — [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46766395373) aborted 17 s after the request, 3 partial commits pushed, no PR. But a reply queued during the run started [another run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46766654547) when the first ended |
| Undelegated mid-run, crash or timeout, merged PR, dismissal, another Node version | **not tested** |

The worker handled 7 events in 0.5 to 3.1 s, plus 2 stop events it ignores on purpose. In the first and the answered run, the public log was searched for ticket text and had none.

## Known issue, fixed but not retried

Linear holds a reply while a run is going and delivers it when the run ends. After a stop the ticket is back in Todo, so that reply started a new run. Fixed in code by removing the delegate on stop, before the closing message; not yet retried with a real ticket.

Not covered: if removing the delegate fails, or the GitHub job is cancelled, cleanup's error message can still release the reply.

## App token (issue #5)

On `amitbaz/sandcastle-dummy`, with the caller pointed at the `app-token-ci` branch:

| Check | Result |
|---|---|
| Without the two secrets, nothing changes | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46869150539), PR 4 by `github-actions[bot]`, CI held for approval, `Result: done` |
| Secrets set, Pull requests permission not accepted: falls back | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46871203338) logged `GitHub token request failed: HTTP 422`, PR 6 by `github-actions[bot]`, CI held |
| A wrong `FACTORY_APP_ID` falls back too | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46869864719) logged HTTP 401 for both the App lookup and the token, PR 5 opened. The fallback note then named only the permission; it now names the two secrets as well |
| A finished run's new PR is authored by `<app>[bot]` and its CI starts without approval | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46873182699), PR 8 by `factory-amitbaz[bot]`, [CI](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46873383692) ran and passed |
| A finished run's push to an open PR starts CI without approval | **pass**: PR 7, [CI](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46872756992) ran on the App's push; the earlier push with `GITHUB_TOKEN` was held |
| Commits are authored by `<slug>[bot]` | **pass**: commits on PRs 6, 7 and 8 by `factory-amitbaz[bot]` |
| The delegating person can approve the App's PR | **pass**: the delegating person's approval of PR 8 was accepted |
| A finished run opens a PR on a branch an earlier partial run pushed with `GITHUB_TOKEN`: does CI start? | **not tested**: the blocking run in the test made no commits, so nothing was pushed |

## Triage

On `amitbaz/sandcastle-dummy`, with the worker deployed from the `triage` branch and the caller at `factory.yml@triage`, on 2026-12-02. Every run's public log was searched for its ticket's text (and for the reply in BAZ-105): none found. Each run's log showed one collapsible section per station.

| Check | Result |
|---|---|
| A ticket that triage finds ready: brief comment, `ready-for-agent` added, then a PR in the same run | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46885571507), BAZ-104, triage 22 s, implement 55 s, [PR 9](https://github.com/amitbaz/sandcastle-dummy/pull/9) by `factory-amitbaz[bot]`, CI passed |
| A ticket that needs information: Triage Notes comment, questions in the session, state restored | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46886327320), BAZ-105, `Result: needs-info`, no implement section, no PR |
| A reply after needs-info triages again with the reply in view | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46886591364), triage 4 min 21 s, then [PR 10](https://github.com/amitbaz/sandcastle-dummy/pull/10) doing what the reply asked |
| A ticket that needs a person: brief comment with the reason, state restored | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46890613428), `Result: human`, no PR |
| A ticket that is already built, and one that is rejected: explanation comment, ticket left open | **already built: pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46891109960), `Result: wontfix`. **Rejected: pass** once the repo had a written decision: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46894155901), BAZ-111, `Result: wontfix` in 18 s, comment "Rejected." citing `docs/adr/0001`. Without that ADR, the same ticket was judged a requested change and implemented ([PR 11](https://github.com/amitbaz/sandcastle-dummy/pull/11)): a doc comment is not a decision |
| A ticket created in Backlog is accepted, and its state is restored when triage ends without a PR | **pass**: BAZ-105 started from Backlog; a second Backlog ticket ending needs-info went back to Backlog, with the session waiting for input |
| A ticket with `ready-for-agent` skips triage | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46892526661), Implement section only, [PR 12](https://github.com/amitbaz/sandcastle-dummy/pull/12) |
| The app's comment `user.id` equals the app user id. The brief lookup depends on it, so if they differ the implementer never sees the brief as its contract | **pass**: BAZ-104's brief comment author is `factory`, the same id as the ticket's delegate |
| The app's comment body comes back from Linear starting with `> *This was generated by AI during triage.*` unchanged. The brief lookup depends on that exact prefix. Since BAZ-152, new comments start with `*Triage note*` instead, and detection accepts both | **pass**: BAZ-104's brief comment starts with the disclaimer, a blank line, then `## Agent Brief`, byte for byte |
| `addLabel` finds `ready-for-agent` and adds it on a real workspace. The Linear field names were checked against Linear's public schema only | **pass**: BAZ-104 and BAZ-105 reached the implement section, which needs the label on the re-read ticket |
| A stop between triage "ready" and the implement pass still writes the brief and the label. Expected, by design | **not tested** |
| The checks above with triage on `claude-sonnet-5-5` (BAZ-118). Every pass above ran triage on `claude-opus-5-5` | **not tested** |
| The public log of a triage run, searched for ticket text | **pass**: all seven runs above |

Seen on BAZ-111: Linear also shows the session's messages as comments by the app (replies in the session's thread). They don't start with the disclaimer, so `latestBrief` never takes one for a brief.

Known gap: if the best-effort comment on a needs-info outcome fails, the session still says the triage notes are on the ticket.

## Spec waves

### The workflow spike

On `amitbaz/sandcastle-dummy`, with throwaway `spike-caller.yml` (`repository_dispatch` `spike-wave`, calls `./.github/workflows/spike-waves.yml`) and `spike-waves.yml` (`workflow_call`: `start`, a two-leg `build` matrix where leg `b` fails after uploading, `merge`) on the default branch, on 2026-12-02. Both files are removed again. `repository_dispatch` runs only the default branch's workflows, so the spike could not live on a branch.

| Check | Result |
|---|---|
| A matrix built from a job output (`fromJSON(needs.start.outputs.wave)`), inside a reusable workflow called from `repository_dispatch` | **pass**: [run 1](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46905823788) ran `build (a)` and `build (b)` from the `start` output |
| `merge` runs although leg `b` failed, and sees both artifacts | **pass**: `build (b)` failed, `merge` ran with `if: always() && needs.start.result == 'success'`, and `download-artifact` with `pattern: outcome-*` logged `Found 2 artifact(s)` (`outcome-a`, `outcome-b`). The run's own conclusion is `failure` |
| A dispatch with `GITHUB_TOKEN` (`contents: write` on the caller) starts the next run | **pass**: `merge` of run 1 dispatched `n=1`, which started [run 2](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46905919291) as a `repository_dispatch` run. Run 2 dispatched `n=2` the same way ([run 4](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46906196054)); `n>=2` did not dispatch. `n` reached the script through `env` and went out as a number with `-F` |
| `concurrency` with `queue: max`: two pending runs both wait and run in order | **pass**: with run 2 running, [run 3](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46905980473) (`n=5`, sent by hand) and run 4 (`n=2`, dispatched by run 2) were both `pending`. Run 3 started when run 2 finished, run 4 when run 3 finished. Nothing was cancelled. The workflow parser accepts `queue: max`, but actionlint does not know the key (`unexpected key "queue" for "concurrency" section`) |
| The same without `queue: max`: which pending run is cancelled | The newest pending run replaces the older one: with `n=5` running, [`n=6`](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46906950015) was **cancelled** when `n=7` arrived, and [`n=7`](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46906992673) ran after [`n=5`](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46906906407) |

Known limit: `getChildren` reads the first 50 sub-issues. A spec with more builds only those 50, and the query's complexity at that size has not been checked against Linear's limit.

Known issue: a cancel during the merge job's own setup, or during "Merge the wave" before the push, leaves the built tickets In Progress (cleanup restores only the spec). Move them to Todo by hand.

Two things the spike showed that the plan has to account for:

- `download-artifact` with `merge-multiple: true` puts every artifact into one directory. Both legs wrote `outcome.json`, so only one survived (`{"id": "b"}`) even though two artifacts were found. Give each leg's file a name that carries its id, or skip `merge-multiple`.
- A push that adds a file whose only trigger is `workflow_call` makes GitHub show one failed run for that file ("workflow file issue"). It is noise from the push, not from the dispatch runs.

### Real tickets

On `amitbaz/sandcastle-dummy`, on 2026-12-02, with the caller pointed at `factory.yml@spec-implement` and the worker deployed from this branch. GitHub had an Actions and webhooks incident that day: dispatches arrived 6 to 30 minutes late, and one reply never became a run.

The spec: four sub-issues. `A`; `B` and `C` blocked by `A`, touching the same file; `D` blocked by `B` and `C`; `C` without `ready-for-agent`.

| Check | Result |
|---|---|
| Waves `A`, then `B` and `C` (planner notes on the spec, two builder jobs in parallel), then `D`; one PR closing all five; spec and tickets In Review | **passed**: BAZ-120, runs [46925414781](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46925414781), [46926691380](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46926691380) (BAZ-123 triaged in its builder), [46928355235](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46928355235); [PR 13](https://github.com/amitbaz/sandcastle-dummy/pull/13), CI green |
| The `B` and `C` conflict is resolved by the merger agent, and the spec branch has four `Factory-Ticket` trailers | **passed**: conflict in `src/greet.ts` and its test resolved. Git appended `# Conflicts` lines after the trailer in one merge message; it still reads as merged |
| `inverseRelations` returns the blockers set in Linear | **passed**, with blockers set through Linear's MCP rather than its UI |
| A second spec where one ticket's description asks a question the agent cannot settle: the others are built, one elicitation, then a reply finishes it | **passed on the second try**. BAZ-125: the planner told the builder to use a placeholder, so nothing was asked ([PR 14](https://github.com/amitbaz/sandcastle-dummy/pull/14), to be closed); fixed in `prompts/plan.md`. BAZ-128: BAZ-130 built and merged, BAZ-131 set aside, one question in the spec's session (run [46933909374](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46933909374)); the reply rebuilt only BAZ-131 and opened [PR 15](https://github.com/amitbaz/sandcastle-dummy/pull/15) with the given slogan (run [46939441680](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46939441680)) |
| A stop during a wave: every builder aborted, no PR, no further wave | **passed**: BAZ-129, run [46936334232](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46936334232). Delegate removed while both builders ran; each reported `stopped` within 10 s, merge reported `stopped`, no PR, spec and tickets back in Todo, "Stopped." in the session |
| Delegating `D` alone while the spec runs is refused with the spec sentence | **passed**: BAZ-124 got "Its spec BAZ-120 is being built by me…"; duplicate dispatches of the spec skipped with no writes |
| The public logs, job outputs and artifacts searched for ticket text: none | **failed, known issue**: `actions/checkout` with `fetch-depth: 0` prints every `factory/…` branch, and branch names carry ticket-title slugs. Also true on `main` before specs. No descriptions, notes, questions or replies found in the logs of all eight runs |
| Cancelling a spec run in GitHub during build: the built tickets and the spec are back in their prior state, nothing is dispatched, and the spec's session shows "The run was cancelled." | **passed on the second try**: BAZ-135. First, run [46946952412](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46946952412): everything was restored, but the merge job starts after the builders are cancelled with `cancelled()` false, so it reported them as failed. Fixed by passing `needs.build.result == 'cancelled'` as `RUN_CANCELLED`. Then run [46949139989](https://github.com/amitbaz/sandcastle-dummy/actions/runs/46949139989): "The run was cancelled.", spec and tickets in Todo, no wave or PR. The `if: cancelled()` steps (a cancel during the merge job itself) are still untested |

## Triage propose & removing ready-for-agent

Verified on `amitbaz/sandcastle-dummy` with caller pointed at `amitbaz/factory/.github/workflows/factory.yml@triage-propose`:

| Check | Result |
|---|---|
| A ticket with `design` label pauses with `## Design Proposal`, removes `design`, graduates out of `Triage` to `Backlog`, and builds after a `"looks good"` reply | **pass**: BAZ-143. Pass 1 (run [47072267619](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47072267619)): posted `## Design Proposal`, removed `design` label, graduated `Triage` → `Backlog`, kept `factory` as delegate, `Result: propose`, no PR. After `"looks good"` reply, pass 2 (run [47072623061](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47072623061)): posted `## Agent Brief`, implemented, opened [PR 17](https://github.com/amitbaz/sandcastle-dummy/pull/17), moved to `In Review`, `Result: done` |
| A small ticket without `design` goes straight from triage to PR without any `ready-for-agent` label in the workspace | **pass**: BAZ-144 (run [47072662483](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47072662483)): posted `## Agent Brief` and implemented in one run, opened [PR 16](https://github.com/amitbaz/sandcastle-dummy/pull/16), moved `Triage` → `In Review`, no `ready-for-agent` label added, `Result: done` |
| A `human` or `wontfix` ticket started in `Triage` graduates to `Backlog` and clears `delegate` | **pass**: BAZ-142 (`wontfix` / `already-implemented`, run [47071791200](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47071791200)): graduated `Triage` → `Backlog` (left open), cleared `delegate`, `Result: wontfix` |
| A `needs-info` ticket started in `Triage` stays in `Triage` and keeps `delegate` | **pass**: BAZ-145 (run [47072848049](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47072848049)): posted `## Triage Notes`, returned `In Progress` → `Triage`, kept `factory` as delegate, `Result: needs-info` |

## Spec triage sees the spec and wave notes (BAZ-138)

Untested on real services: a sub-ticket triaged in its builder now gets the spec and the planner's notes in its prompt, read once and shared with implement. Covered by unit tests only.

## Triage of a bug that does not reproduce (BAZ-141)

Untested on real services: `wontfix` gains a third reason, `cannot-reproduce`, posted as "I couldn't reproduce this." (before BAZ-152, "Could not reproduce.") and handled like the other `wontfix` reasons (delegate cleared, ticket left open, graduates out of `Triage`). Whether the triage model picks it over `needs-info`, `rejected` or `ready` for a real irreproducible bug is not checked. Covered by unit tests only.

## Spec triage cuts its branch from the spec branch (BAZ-139)

Untested on real services: a sub-ticket triaged in its builder now has `factory-triage` cut from the spec branch, so a Wave 2+ ticket is triaged against what earlier waves merged. A single-ticket run still cuts it from the default branch. Covered by unit tests only.

## Factory architecture (Hopper, Lines, Stations, `run.yml`, `factory-run`)

Verified on `amitbaz/sandcastle-dummy` on 2026-12-03 with the worker deployed from `factory-architecture` (emitting `factory-run`), caller pointed at `amitbaz/factory/.github/workflows/run.yml@factory-architecture`, and the Linear app renamed from `factory` to `hopper` (no token or secret changes):

| Check | Result |
|---|---|
| Renaming the Linear app from `factory` to `hopper` keeps existing client-credentials tokens and webhooks working | **pass**: both Orders delegated to `hopper` opened sessions and dispatched `factory-run` |
| Single Ticket (`ship-ticket` Line): `startOrder` → `triage` → `implement` → PR | **pass**: BAZ-146 (run [47127780271](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47127780271), 1m32s): `Triage` and `Implement` sections ran, opened [PR 18](https://github.com/amitbaz/sandcastle-dummy/pull/18) by `factory-amitbaz[bot]` with CI green, moved `Todo` → `In Progress` → `In Review`, `Result: done`, zero ticket text in public logs |
| 2-Ticket Spec (`ship-spec` Line): `startOrder` → `plan` → parallel `build` (`triage` + `implement`) → `merge` → one PR | **pass**: BAZ-147 (`BAZ-148`, `BAZ-149`; run [47127843184](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47127843184): `start` 51s, parallel `build` 2m1s & 1m42s, `merge` 55s): resolved same-file edits in `src/greet.ts`, opened [PR 19](https://github.com/amitbaz/sandcastle-dummy/pull/19) by `factory-amitbaz[bot]` with CI green, moved Spec and both Tickets to `In Review`, `Result: done`, zero ticket text in public logs |

## Hopper's voice (BAZ-152)

Verified on `amitbaz/sandcastle-dummy` on 2026-12-03, with the worker deployed from `amitbaz2/baz-152-hopper-has-a-voice-a-personality-and` and the caller pointed at `run.yml@` that branch (set back to `@main` afterwards). "Before" is the text `main` posts for the same outcome.

| Outcome | Ticket and run | Before | After |
|---|---|---|---|
| Done, from a brief written on `main` (old header) | BAZ-157, run [47174517575](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47174517575) | One paragraph ("Added farewell(…) to src/greet.ts… Committed as 072f70b."), then the bare PR URL | Lead sentence, **What changed**, **How I checked** (typecheck, `npm test` 4/4, `vite build`), **Needs your eyes** ("I'm an agent and didn't open the page in a browser"), a `+++ Details` block, then "Pull request to review: …/pull/20" |
| Needs info | BAZ-158, run [47174294989](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47174294989) | `<questions>` + "My triage notes are on the ticket. Reply to triage again." | "I'm stopped because I can't tell which greeting is wrong, and I couldn't reproduce it.", two numbered questions with options and a pick, then the fixed reply line once |
| Propose | BAZ-159, run [47174297376](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47174297376) | `<proposal>` + "The full proposal is on the ticket. Reply to approve or ask for changes." | A 2-line summary, four numbered decisions each with "My pick", then the fixed pointer once |
| Needs a person | BAZ-160, run [47174305022](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47174305022) | "This needs a person, so I stopped after triage: `<reason>`…" | "This one needs a person, so I stopped after triage.", the lead sentence, the evidence (`ci.yml` has no Node matrix), then the fixed next step |
| Won't do (rejected) | BAZ-161, run [47174309646](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47174309646) | `<explanation>` + "I left the ticket open…" | Lead sentence, evidence bullets citing ADR 0001, where the change would belong (`src/main.ts`), then the fixed next step. The triage comment opens "I'd advise against building this, for the reasons below." |
| Failed (run cancelled in Actions) | BAZ-162, run [47174337207](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47174337207) | "The run ended before it could report a result.\n\nRun: …\n\nReply to try again." | "The run ended before I could report a result.\n\nReply and I'll try again.\n\nRun log: …" (run link last) |
| Can't start (no repo label) | BAZ-163, worker only | "I can't start yet:\n- Add a repo label such as repo:owner/name.\nReply when that is done." | "I can't start this yet:" + `- Add a repo label such as `repo:owner/name`, so I know which repository to work in.` + "Reply when that's done and I'll start." |

| Check | Result |
|---|---|
| A `*Triage note*` comment posted by the app reads back byte for byte | **pass**: BAZ-158, BAZ-159, BAZ-160 and BAZ-161 comments start with `*Triage note*\n\n` |
| A ticket whose brief has the old header goes straight to implement | **pass**: BAZ-157's second run posted no new triage comment and implemented from the `> *This was generated by AI during triage.*` brief |
| The model doesn't add its own reply line after `closing()`'s | **pass** on BAZ-158 and BAZ-159 |
| Persona or message text in the public log | **none**: the five logs hold only branch names from `git fetch` (the known BAZ-134 issue, not new) |
| `+++` folds in an activity body | **pass**: BAZ-157's done message shows a collapsed "Details" row, checked by eye in Linear |
| `- [ ]` renders in an activity body | **renders, not clickable**: BAZ-163 showed boxes nobody can tick, so missing conditions are now a plain bullet list |
| A Linear URL renders as a mention in an activity body (including inside bold) | **not exercised**: no message in these runs named another ticket; the spec stuck message was not run |
| Re-delegating a ticket that already has a session | **observed**: removing and re-adding the delegate on BAZ-157 started no run; a reply in its session thread did |

## Conversation spike (BAZ-155)

On `amitbaz/sandcastle-dummy` (throwaway branch `spike-155`) and Linear BAZ-164, on 2026-12-04. Details, run links and timings are in `docs/research/2026-12-04-hopper-architecture-and-cost.md`, section 8.

| Check | Result |
|---|---|
| Agent text and tool calls reach the host while the agent runs (sandcastle `onAgentStreamEvent`) | **pass**: first event after 0.7 s |
| A session resumes inside the live `bwrap()` sandbox with `captureSessions: false` | **pass**: `claude -p --continue` through `sandbox.exec` answered from the earlier run in 2.1 s; the session file never left the sandbox's home |
| A `PostToolUse` hook passes a message the host writes mid-run to the agent | **pass**: it arrived with the next tool result, and the agent acted on it |
| `total_cost_usd` in the `result` line under subscription auth | **present** |
| A thread reply made through the API while the app's turn is open | **delivered at once**: `prompt` activity 0.2 s later, the worker answered 1 s later |
| A new top-level @mention while a session's turn is open | **opens a new session**; it does not reach the open one |
| A reply typed in Linear's UI while the turn is open | **held in the web app**, not on the server: it waits above the input with Send and ✕ until the turn ends (a `response`). Pressing Send delivered it at once, and the worker answered 0.7 s later. This explains the hold under "Known issue" |

## Mention delegates the ticket (BAZ-168)

A `created` session on a ticket with no delegate now sets the delegate to the app in the worker, then checks the other conditions and dispatches. Covered by unit tests only; not run against Linear.

| Check | Result |
|---|---|
| An @mention on an undelegated ticket delegates it and starts one run | **not tested** |
| Setting the delegate through the API opens no second session and sends no second `created` webhook (a second one would find the delegate set and could dispatch a second time) | **not tested**. BAZ-157 showed re-delegating a ticket that already has a session started no run, which suggests it does not |
| `app:assignable` is enough for the app to delegate a ticket to itself | **not tested** |

## A follow-up on a ticket In Review (BAZ-169)

A delegated ticket in the team's In Review state now passes the start conditions, in the worker and again in the Line. The run moves it to In Progress and returns it to In Review however it ends. Other started states are still refused. `leftStartedAfter` now also counts a move into In Review, so a request queued behind a run that delivered is skipped. Covered by unit tests only; not run against Linear.

| Check | Result |
|---|---|
| A reply on a ticket In Review with an open PR starts one run that updates that PR, and the ticket ends In Review | **not tested** |
| Linear's issue history returns `toState { name }`, so a run that finished In Review is seen as an end by `leftStartedAfter` | **not tested** |
| Two replies sent quickly on a ticket In Review start one run, not two | **not tested** |

## One sandbox per job (BAZ-165)

A job now creates one `bwrap()` sandbox with `createSandbox()` on its first station's branch, installs once, and runs every station in it; implement switches to the ticket branch inside the sandbox after a reset. Covered by unit tests, which run the reset and checkout with real git in a plain worktree (`test/sandbox.test.ts`). Checked on `amitbaz/sandcastle-dummy` on 2026-12-04, with the caller at `run.yml@hopper/baz-165-one-sandbox-per-job-install-the-repo-once-not`, through BAZ-172 ("Add whisper(name)", a twin of BAZ-104): [run 47379181329](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47379181329). The run's log was searched for the ticket's text and branch name: none found.

| Check | Result |
|---|---|
| Install count per job: a ticket run that triages then implements, and a spec builder job, run the setup hook once | **ticket run: pass**: one `creating the sandbox took 6.2s` line, before triage, none before implement. **Spec builder job: not tested**; unit tests count one create |
| Before and after timings: the `creating the sandbox took …s` and per-station lines in the Actions log, against a run on `main` | **measured**: create 6.2 s, triage 8.9 s, switching stations 0.1 s, implement 48.1 s, close 0.3 s. On `main`, [BAZ-104's run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47173680906) took 10.6 s (triage) and 48.8 s (implement), each with its own install. The saving is one install per job, 6 s on this repo, which is within the agent's run-to-run variance. A repo with a real install is needed to show it |
| A ticket goes from triage to a PR in one job | **pass**: triage returned `ready`, then [PR 21](https://github.com/amitbaz/sandcastle-dummy/pull/21) by `hopperai[bot]` with green CI, `Result: done` |
| `git checkout` inside a real `bwrap()` sandbox moves `HEAD`, and implement's commits land on the host's ticket branch | **pass**: the sandbox was created on the triage branch and switched in 0.1 s. Implement's commit `055841e` is on the ticket branch, pushed from the host into PR 21 |
| A stop or timeout during a station, then `close()`: the handle closes after an aborted `sandbox.run()` | **not tested**; read from sandcastle 0.16.1's typings and code |
| A cancelled job prints no worktree path (it holds the branch name) | **not tested**; `quietOnShutdown()` covers it in unit tests |
| `createSandbox()` takes no abort signal, so a stop during the install takes effect only when the install ends | **known**, read from sandcastle 0.16.1 |

## Diagnostics in the session (BAZ-173)

BAZ-153 replaced the `Used tools` actions below with the live line; the evidence thought is unchanged.

A run posted its agents' tool names to its Linear session as `Used tools` action activities, at most one a minute, and a station whose `<result>` is missing or unusable posts the text it matched (or the end of its output) as a thought, with known secrets replaced. The `<result>` parser now takes the last `</result>` and tries each `<result>` before it, nearest first: BAZ-173's own triage ([run 47383557714](https://github.com/amitbaz/hopper/actions/runs/47383557714)) failed with `contains invalid JSON`, and a `<result>` named in earlier prose, which a ticket about result tags invites, reproduces that failure in the old parser. Covered by unit tests only.

| Check | Result |
|---|---|
| Linear accepts `action` activities with `action` and `parameter`, and shows them in the session | **not tested** |
| sandcastle 0.16.1 sends every raw stream-json line, a subagent's included, to `onAgentStreamEvent` in file logging mode | **not tested**; read from its code |
| A long run's session stays readable at one action a minute | **not tested** |
| BAZ-173's triage failure was a `<result>` in earlier prose | **not confirmed**: the run kept no agent output. Re-running it would show the evidence in the session |

## Live progress in the session (BAZ-153)

A run now keeps a checklist on its Linear session (Triage, Implement, Push, Pull request for a ticket; plan, build and merge per wave, then Pull request, for a spec), posts one ephemeral `action` as a live line at most every 20 seconds while an agent works, ends each station with a `response` milestone, checks in after 20 quiet minutes, sets the session `summary` to the order's title and adds the pull request as a `Pull request` link. The `Used tools` feed from BAZ-173 is gone. Covered by unit tests only. I'm an agent and had no access to Linear or `sandcastle-dummy` while building this, so every check below is unverified.

| Check | Result |
|---|---|
| How the checklist renders: a ticket's four steps, a canceled (skipped) Triage on a ready ticket, and a spec's growing wave steps | **not tested** |
| Linear accepts `ephemeral: true` on an `action` activity, and the next activity replaces the live line in place | **not tested** |
| A plan update alone keeps a session from going stale (Linear's docs don't say) | **not tested**; the code does not rely on it: check-ins count only activities |
| An ephemeral check-in thought every 20 quiet minutes keeps a 45-minute station from going stale | **not tested** |
| A reply typed during triage arrives before implement starts, now that triage ends with a `response` | **not tested** |
| The session reads as complete between a station's milestone and the next live line | **expected**: a plain `response` completes the turn. The Owner accepted this |
| `agentSessionUpdate` takes `plan`, `summary` and `addedExternalUrls` with the app's current scopes | **not tested**; the scopes were not changed |
| The live line's file paths are the sandbox's absolute paths | **expected**, read from Claude Code's tool inputs; not shortened |
| A spec's earlier waves always read as done in the checklist, though one could have had its plan skipped or a ticket set aside | **known**: only the wave number travels between jobs |
| A job that crashes before reporting leaves its checklist as it was; cleanup does not cancel the steps | **known** |

## Review loop and PR station

Implement is followed by a read-only review station and up to two fix rounds (three reviews), then a PR station writes the pull request's judgement parts while code assembles the rest. Spec tickets carry their review and checks to the spec's PR in their built comment. Covered by unit tests only; not run against real services.

| Check | Result |
|---|---|
| The review station (`claude-opus-5-5`) and the PR station (`claude-sonnet-5-5`) return a `<result>` that matches `reviewSchema` and `prTextSchema` | **untested on real services** |
| Implement and merge agents report the `checks` field (it defaults to none when missing, so the PR then says "No checks were reported.") | **untested on real services** |
| A spec ticket's built comment keeps its `*Review and checks*` mark after Linear normalizes the comment, so the spec's PR finds each ticket's review and checks | **untested on real services** |
| The spec PR writer runs in the `start` job (every ticket already merged) and in the `merge` job, inside their step timeouts | **untested on real services** |
| The raised workflow timeouts (`start` and `build` steps 340 minutes, jobs 355; `merge` step 110, job 130) are accepted by GitHub-hosted runners, and a Run near its 330-minute budget still opens its PR | **untested on real services** |

## Session board live check

Run by the Owner on 2026-12-05 against BAZ-183, with a throwaway script that used the app's own token. It set a session summary and an 8-entry plan, posted two ephemeral actions, posted an elicitation with one `select` option, and created then edited a comment.

| Check | Result |
|---|---|
| (a) Plan entries hold a ~110-character sentence | **pass**: long entries wrap to two lines. Markdown is not rendered: backticks show literally, so plan steps are written without them. A completed entry shows a check mark and grey text |
| (b) Where the summary shows | **pass**: it is the session panel's title. It stayed after a later `response` |
| (c) Where the `select` option shows, and what a click sends | **pass**: a chip in the session's reply box. The thread shows the elicitation as "Needs input", and Linear appends "Please reply with an option:" and the option list to its comment. A click sends a `prompt` whose body is the option (label and value were both `Take all my picks`) |
| (d) A comment edit notifies | **pass**: neither creating nor editing the app's comment put anything in the Owner's inbox, and the comment shows "(edited)". The ledger is edited in place |
| (e) `signalMetadata: { options: [{ label, value }] }` with `signal: "select"` is accepted | **pass** |
| Opening a session with `agentSessionCreateOnIssue` also wakes the Foreman | **known**: the worker answered the new session like any other (here: "Add a repo label") |

## One working session per ticket

A ticket runs one Claude session (`src/stations/work.ts`) that asks, builds and takes fixes and replies by resuming. Unit tests cover it with injected dependencies (`CLAUDE.md`, Commands). Each row below stays `not tested` until a run is recorded. The `single-ticket` and `decide` e2e scenarios passed on 2026-12-05. What the Session board does in Linear is under "Session board live check".

| Check | Result |
|---|---|
| A session resumes after the reviewer's station reset (`git reset --hard`, `git clean -fd`, agent config cleared) and finds its transcript | **pass**: BAZ-188, [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47549152871): the reviewer flagged a finding and the fix round resumed the session |
| A resumed session works inside `bwrap()` after a run with `captureSessions: false`: the transcript survives in the sandbox's `~/.claude/projects` | **pass**: the same run, and the `decide` e2e scenario ([run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47550313419)) |
| A reply within the linger reaches the same session: "Got your reply" is posted and the build carries on | **pass**: `decide` e2e scenario, BAZ-191, [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47550313419): "Take all my picks" taken 2 s after it was sent, PR 30 opened |
| A reply after the linger starts a new job that builds from the ticket, the *Decisions* comment and the thread, and does not ask a decided question again | **not tested** |
| The run a reply queued behind a lingering job logs `skipped: the reply was already answered` | **pass**: [run](https://github.com/amitbaz/sandcastle-dummy/actions/runs/47550416927). Once, on 2026-12-05, a reply sent during the linger queued no run at all; the cause is unknown and two later runs queued it |
| A reply sent while a job builds (Send pressed, not held by Linear) is answered by its queued run once the job ends, and a request the job already read is skipped (BAZ-184) | **not tested**: unit tests only. Each job now posts the `REQUEST_TAKEN` thought after its first read of the session |
| A stopped resumed session ends: each sandcastle exec is its own PID namespace, so the resume command runs a watcher that `pkill`s the session when a stop file in the shared `/tmp` appears | **not tested** on a real runner: whether the watcher and `pkill` stop it |
| `timeout` and `pkill` exist in the sandbox image | **not tested** |
| Discuss mode on a real ticket: an answer in the thread, no commits, and the ticket's state untouched | **not tested** |
| A job clears the last job's checklist | **fixed**: Linear rejects an empty `plan` (it takes 1 to 100 entries), so the first e2e runs logged "updating the checklist failed"; an empty checklist is now sent as `null` |
| A delegated ticket in a team that sends new tickets to Triage | **known, by design**: with no words from the person it is only triaged. The e2e suite creates its tickets in Backlog for that reason |
| The job card and hand-off match the session-first spec (BAZ-192): the review's result before the decisions, at most 5 decisions on the card, and a hand-off that leads with the PR and the `I decided` lines | **not tested**: unit tests only. The pull request and run links still show in the order they were added (Run, then Pull request); the spec sketches Pull request first, and how Linear orders them is unchecked |
| The shorter hand-off (BAZ-194): each check posted as a permanent `action` with a `result` renders as a finished row ("Ran `npm test`", "41 passed"), does not notify and does not become a thread comment; the hand-off leads with the summary and ends with "Ready for review" and the PR | **not tested**: unit tests only. Linear's docs list `result` on action content; how it renders, and whether a permanent action notifies, is unchecked. A summary over 300 characters makes the result unusable, so the run fails with the agent's text in the session |
| A mention's words reach REQUEST: "@Hopper triage this" starts a `created` session whose `agentSession.comment` is the mention, and the job reads it as the request | **not tested** |

## Branch names in the checkout log

On 2026-12-05 the `sandcastle-dummy` runs for BAZ-177 to BAZ-182 showed that every job's checkout of the target printed each branch it fetched (`fetch-depth: 0`), and a branch name holds its ticket's title. The spec's merge job log named `hopper/baz-177-add-shoutname`, among others. The jobs now check out one commit, and the setup action fetches every branch, the history and the tags with `git fetch --quiet`, its output discarded, the token in env.

| Check | Result |
|---|---|
| The fetch step leaves the same refs a full checkout did (every `refs/remotes/origin/*`, unshallowed) and prints nothing but the mask line | **tested locally** against `sandcastle-dummy`: 9 remote refs, full history, no output; a failure prints only the fixed error |
| A real run's log has no `[new branch]` line, and the Lines still find their branches (ticket, spec, earlier PR branch) | **untested on real services** |
| `github.token` reaches the composite action and can read a private target | **untested on real services** |

## Attached images (BAZ-193)

Links on `uploads.linear.app` answer 401 without a token, so an agent could not open a ticket's images. Before each station's prompt reaches the agent, the host fetches each linked upload with the app's Linear token (`createLinear().upload`, that host over https only, a redirect followed once without the token), copies it to `/tmp/linear-uploads/` in the sandbox, and appends an `ATTACHMENTS` list of the local copies. Images (PNG, JPEG, GIF, WebP) and PDFs only, up to 10 files of 10 MB each per job. Unit tests cover it with a fake fetch and a fake sandbox.

| Check | Result |
|---|---|
| The app's client-credentials token is accepted by `uploads.linear.app` | **not tested** |
| Whether `uploads.linear.app` serves the file or redirects to signed storage | **not tested**: both are handled |
| `base64 -d` exists in the sandbox and the agent opens the copy with its Read tool | **not tested** |

## The saved session (BAZ-195)

A ticket's working Claude session is kept between jobs, sealed (AES-256-GCM, key from the Linear client secret) on `refs/factory/sessions/<issueId>` in the target repo, so a reply after a job ended continues the same conversation without a lingering runner. A reply still waits for a new job to start, so this does not make replies instant; that is left for a later ticket. The setup action now keeps npm's download cache between jobs and skips apt when the runner already has `bwrap`. Unit tests cover the sealing, the store against a local bare remote, the sandbox's export and restore with a real shell, and the line's load, resume, fallback and save with fakes. I'm an agent and had no access to GitHub or Linear while building this, so every check below is unverified.

| Check | Result |
|---|---|
| `github.token` can push and fetch `refs/factory/sessions/*` on the target repo, and no workflow or ruleset reacts to the ref | **not tested** |
| The worktree path, and so Claude's project directory, is the same in the next job, and `claude --resume` finds the restored transcript there | **not tested**: a mismatch falls back to a fresh session |
| A reply after an answer, a needs-info triage or a PR continues the saved session and does not ask a settled question again | **not tested** |
| How long a reply's new job takes to start, before and after the npm cache and the apt skip | **not measured** |
| The npm cache restores on a second run of the setup action and `npm ci` still verifies against the lockfile | **not tested** |

