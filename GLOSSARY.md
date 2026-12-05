# Factory

An automated software engineering plant where an Owner delegates issues to a single representative (the Foreman, named **Hopper** by default), who routes each Order onto the right Production Line and coordinates specialist Stations to deliver verified work.

## Roles

**Factory**:
The automated software engineering plant that turns delegated Orders into verified deliverables (pull requests, specs, or research findings).
_Avoid_: Bot, platform, agent

**Owner**:
The person who delegates work to the Foreman and makes decisions at Decision Gates.
_Avoid_: User, client, requester

**Foreman**:
The Factory's single representative in the issue tracker (named **Hopper** by default). Receives delegated Orders, selects the Line, coordinates Stations, owns every tracker write, and speaks to the Owner in first person.
_Avoid_: Bot, dispatcher, orchestrator

## Floor Structure

**Line** *(full: **Production Line**)*:
An end-to-end sequence of Stations and Gates that turns an Order into a specific deliverable (such as shipping a Ticket, shipping a Spec, breaking down an idea, or researching a question).
_Avoid_: Workflow, pipeline, procedure

**Station**:
A self-contained specialist unit with one responsibility, one prompt, and a typed result. A Station never contacts the issue tracker or knows which Line invoked it.
_Avoid_: Machine, step, droid, minion, pass

**Run**:
One unattended execution started by an Owner action (delegation or reply), continuing across Stations until the Line completes its deliverable or stops at a Decision Gate.
_Avoid_: Session

**Session**:
The conversation thread attached to an Order in the issue tracker where the Owner and Foreman exchange progress, questions, and decisions across Runs.
_Avoid_: Thread, chat, run

**Checklist**:
The list of a Spec Run's waves on its Session (Linear's agent `plan`), each pending, in progress, completed or canceled. A Ticket's Session shows a Job card instead. Not the plan Station, which plans a spec's wave.
_Avoid_: Plan, todo list

**Working session**:
The one Claude Code session that works a Ticket from the first read to the hand-off: it picks the Mode, asks, builds, and takes the Owner's replies and the reviewer's fixes into the same conversation. It is not the Session, which is the thread in the issue tracker.
_Avoid_: Agent, triage pass, implement pass

**Job card**:
What a Ticket's Session shows of the current state, updated in place: a headline (one sentence), steps taken from the working session's own to-do list, the decisions and the review's outcome, and the Live line. It is read as it stands, not as a history.
_Avoid_: Progress log, status feed

**Ledger**:
The one comment on a Ticket, edited in place, that lists every decision made on it (*You decided*, *I decided*, or still open) and folds the brief a fresh working session restarts from. Decisions that belong in the repo are recorded there the repo's own way.
_Avoid_: Brief comment, decision log

**Mode**:
How the working session handles a Ticket when the Owner's words don't say. *Just do it*: nothing is the Owner's to decide, so build. *Build and flag*: some decisions would have been the Owner's but are settled or can be vetoed in review, so build and flag them *I decided*. *Think together*: a decision that is the Owner's is open, so ask about only those, in one round, then build.
_Avoid_: Level, tier

**Linger**:
The time a job waits, with its sandbox and working session kept, for the Owner's reply to a round of decisions (`linger-minutes`, 15 by default). A reply within it reaches the same session; after it, a reply starts a new job from the ledger.
_Avoid_: Timeout, idle, hold

**Live line**:
One replaceable line on the Session saying what a Station's agent is doing now.
_Avoid_: Feed, log

**Milestone**:
A permanent line on a Spec's Session that ends a Station and the agent's turn. A Ticket's Session has none.

**Check-in**:
A short line the Foreman posts when a Session has been quiet for 20 minutes, so it never goes stale.

**Decision Gate**:
A point where the Foreman pauses the Run and asks the Owner in the Session (missing information, design proposal, blocked question, or pull request review). Only a Spec's Tickets pass one. A single Ticket asks a round of decisions in its working session instead (see Mode and Linger).

**Quality Gate**:
An automated check inside a Run (test suite, typecheck, merge check, or review Station) that requires no Owner action.

## Work & Spec Scheduling

**Order**:
Any issue delegated to the Foreman to start or continue a Run.

**Ticket**:
A single actionable issue with no open sub-issues, either standalone or a direct sub-issue of a Spec.
_Avoid_: Sub-ticket, task, card, story

**Spec**:
A parent issue with one or more open sub-issues (its Tickets), ordered by blocking links and delivered together as a single pull request.
_Avoid_: Epic, parent ticket, project

**Wave**:
One parallel batch of ready Tickets built and merged together while shipping a Spec.
_Avoid_: Batch, phase, stage

**Ready**:
A Ticket inside a Spec that is not merged, Done, or Canceled, and whose blockers inside the Spec are merged, Done, or Canceled (and whose blockers outside the Spec are Done or Canceled).

**Merged**:
A Ticket whose changes are recorded on the Spec's integration branch.

**Busy elsewhere**:
An unmerged Ticket inside a Spec that is already In Progress or In Review outside the current Wave; its dependents wait until it is Done or Canceled.

**Set aside**:
A Ticket in a Spec that ended the Run stuck, failed, stopped individually, or unmerged, together with every Ticket that depends on it.
