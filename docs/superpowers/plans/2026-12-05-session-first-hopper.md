# Session-first Hopper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For single tickets, replace the triage → implement handoff with one working Claude session. Show its state as a job card in the Linear session, record decisions in one ledger comment, and let a reply reach the same live session during a 15-minute linger. After the linger, a reply restarts from the ledger (approach A).

**Architecture:**
- `ship-ticket` runs a new **work** station. It reads the person's words, the ticket's state and the ledger, and returns one of four typed results: `answer`, `verdict`, `ask`, `done`.
- `ask` posts one round of decisions and lingers in the live sandbox, polling the session.
- A reply, or a review finding, resumes the same Claude session through `claude --resume <id>` inside the sandbox.
- The checklist comes from the agent's own `TodoWrite` calls, plus decision and review entries the host appends.
- `ship-spec` keeps its triage and implement stations unchanged.

**Tech Stack:** TypeScript run through tsx (no build step), `node:test`, zod, `@ai-hero/sandcastle` (`bwrap`), the Linear GraphQL Agent API, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-05-session-first-hopper-design.md`. Research: `docs/research/2026-12-05-hopper-session-board.md` and `docs/research/2026-12-05-session-continuity.md`.

**Out of this plan:**
- Approach B (carrying the transcript across jobs). It gets its own plan after spike 1 in the continuity research (§11).
- The job card for specs.

## Global Constraints

- The `CLAUDE.md` invariants hold.
  - Logs carry fixed step names and error classes only. Throw `SafeError` for anything that may be logged.
  - Agent text reaches Linear only after `redact()` with the `src/secrets.ts` values.
  - Prompts go inline, never through `promptFile`.
  - Child processes use argument arrays, and any shell string is built from fixed text plus validated tokens quoted with `sh()`.
  - `src/` stays persona-neutral.
  - `worker.ts` imports stay free of `node:` modules, which includes `voice.ts`, `agent-session.ts` and `linear.ts`.
- All fixed text a person reads lives in `src/voice.ts` and is covered by `test/voice.test.ts`.
- Decision words: `You decide` (open), `You decided` (answered), `I decided` (Hopper's call, flagged).
- Rule line, verbatim: `Reply about any you want to change. The rest go with my picks.` One `select` option, label and value `Take all my picks`.
- Budgets:
  - Headline (session `summary`): at most 80 characters (`HEADLINE_MAX`).
  - Plan entry: at most 120 characters (`STEP_MAX`).
  - The agent's own steps: at most 6. Decisions per round: 1–5 open.
  - Hand-off: at most 3 short paragraphs, no headings.
- Linger: default 15 minutes, set per factory (`linger-minutes` input, env `FACTORY_LINGER_MINUTES`, 0–60). Poll every 5 s (`LINGER_POLL_MS = 5_000`). Times shown to the person are written `HH:MM UTC`.
- Only three kinds of thread post on a ticket: one round of decisions (`elicitation`), the hand-off (`response`), and stopped/failed (`response`/`error`). Discuss mode adds the answer (`response`). No station milestones on tickets.
- The `design` label no longer exists anywhere.
- The ledger comment starts with the line `*Decisions*`. It is written only when a job pauses or ends, never mid-run.
- The ticket moves to In Progress only on the agent's first file edit. It leaves In Progress before a linger starts.
- Commands: `npm test`, `npm run typecheck`, `npx wrangler deploy --dry-run`, `actionlint`.

## Review Focus

1. **The agent never calls `TodoWrite`.** The card must still show the headline and the decision/review entries, with no empty or stale steps. → Task 5 test `no TodoWrite: plan holds only the tail`.
2. **A second reply arrives while the resumed session is working.** It must not be marked as taken, so its queued run handles it afterwards. → Task 9 test `alreadyTaken is false for a reply sent while the resumed session worked`.
3. **The agent returns `ask` with 0 or 6+ open decisions, or `done` without a headline.** It must fail with result evidence in the session, not post a broken round. → Task 7 schema tests.
4. **A reply after the linger ("Take all my picks") starts a new job.** The new working session must get the ledger, including the open decisions and the folded brief, plus the reply as the request. → Task 7 prompt test and Task 10 test `reply after the linger restarts from the ledger`.
5. **A stop pressed during the linger.** The job must post the stopped message, never resume, and restore the ticket's state. → Task 10 test `stop during the linger`.

---

### Task 1: Live check of Linear's surfaces (spike, run by Amit)

This gates Tasks 4, 5 and 10. Nothing from it is committed except the results.

**Files:**
- Create (not committed): `/private/tmp/claude-501/<scratch>/live-check.ts`
- Modify: `docs/verify-first.md` (new section "Session board live check")

- [ ] **Step 1: Write the throwaway script.** It uses `createLinear` with `LINEAR_CLIENT_ID`/`LINEAR_CLIENT_SECRET` from env, and the functions in `src/agent-session.ts`, plus raw `gql` for anything new. It:
  - creates an issue in team BAZ;
  - opens a session on it with `agentSessionCreateOnIssue` (as in the BAZ-155 spike);
  - sets `summary` to an 80-character sentence;
  - sets a `plan` of 8 entries: 3 `completed` with ~110-character sentences containing inline code, 1 `inProgress`, 2 `pending`, 1 `canceled`, and 1 entry starting `You decide:`;
  - posts two ephemeral `action`s 5 s apart;
  - posts an `elicitation` with `signal: "select"` and `signalMetadata: { options: [{ label: "Take all my picks", value: "Take all my picks" }] }`;
  - creates a comment, then updates its body with `commentUpdate`.
- [ ] **Step 2: Amit runs it** (`LINEAR_CLIENT_ID=… LINEAR_CLIENT_SECRET=… node --import tsx <path>`). He looks at the issue view, the session view, the inbox and mobile, clicks the option, and records:
  - (a) how plan entries render: Markdown, length, canceled entries;
  - (b) where the summary shows, and whether it survives `complete`;
  - (c) whether the select renders in the thread, the session or both, and whether the resulting `prompt` body carries the label or the value;
  - (d) whether the comment edit sent a notification;
  - (e) whether `signalMetadata` with that shape was accepted.
- [ ] **Step 3: Record the results** in `docs/verify-first.md` as a table, one row per check (a)–(e), marked pass/fail with what was seen.
- [ ] **Step 4: Gate.**
  - If (a) fails (entries can't hold a sentence), stop and bring it to Amit: the spec's fallback (ledger in the thread) changes Tasks 5 and 10.
  - If (d) shows an edit notifies, Task 4's `writeLedger` uses the spec's fallback (a permanent folded `thought`) and is called only at the hand-off.
  - If (e) needs another shape, use the accepted one in Task 3.
- [ ] **Step 5: Commit** `docs/verify-first.md`: `git commit -m "Record the session board live check"`.

---

### Task 2: Remove the `design` label

**Files:**
- Modify: `src/conditions.ts:8-10`, `src/stations/triage.ts:57-70`, `src/stations/plan.ts:32`, `src/lines/ship-spec/build.ts:98`, `src/lines/ship-ticket.ts:87`, `docs/setup.md:157,161,171-174,195`, `README.md:52`
- Test: `test/conditions.test.ts:33-39`, `test/stations/triage.test.ts`, `test/stations/plan.test.ts`

**Interfaces:**
- Produces: `conditions.ts` without `DESIGN_LABEL`, `hasDesignLabel` or `designLabelId`. `triage()` no longer takes `removeLabel` in its `linear` deps.

- [ ] **Step 1: Write the failing test** in `test/stations/triage.test.ts`:
```ts
test("triage: a ready result on a ticket labelled design stays ready and removes no label", async () => {
  // ticket.labels includes { id: "l1", name: "design", parent: null }; runTriage returns { status: "ready", brief: "## Agent Brief\n..." }
  // assert: the returned value is a Ticket (not { kind: "propose" }), and removeLabel was never called
});
```
- [ ] **Step 2: Run it.** `node --import tsx --test test/stations/triage.test.ts` → FAIL (it returns propose).
- [ ] **Step 3: Remove the label everywhere.**
  - Delete the three exports in `conditions.ts` and their test.
  - Delete the design branch and the label removal in `triage()`, and drop `removeLabel` from its deps type.
  - Drop `&& !hasDesignLabel(...)` in `plan.ts`, `build.ts` and `ship-ticket.ts`.
  - Rewrite the setup.md rows and README line without the label. Say that asking "show me the design first" replaces it.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit:** `git commit -am "Remove the design label"`.

---

### Task 3: Linear plumbing: comment ids and edits, select, session timestamps

**Files:**
- Modify: `src/linear.ts` (`Ticket.comments`, `getTicket` query, new `updateComment`), `src/agent-session.ts` (`Activity`, `postActivity`, `getSession`), `src/foreman.ts:56-74` (`bindLinear`)
- Test: `test/linear.test.ts`

**Interfaces:**
- Consumes: `REPLY_TAKEN` from `src/voice.ts`. Add it in this task: `export const REPLY_TAKEN = "Got your reply. Picking it up.";`.
- Produces:
  - `Ticket["comments"][number]` gains `id: string`.
  - `updateComment(gql: Gql, id: string, body: string): Promise<void>`, via the `commentUpdate(id, input: { body })` mutation, using `mutate`.
  - `Linear.updateComment(id: string, body: string): Promise<void>`.
  - `Activity` gains `options?: { label: string; value: string }[]`. When it is set, the input adds `signal: "select"` and `signalMetadata: { options }` (the shape confirmed in Task 1).
  - `getSession` messages become `{ from: "person" | "agent"; body: string; at: string }[]`, and the return gains `taken: string[]`: the `createdAt` of every thought whose body is exactly `REPLY_TAKEN`, oldest first.

- [ ] **Step 1: Write the failing tests** in `test/linear.test.ts`:
```ts
test("getTicket returns each comment's id", …);                       // comments[0].id === "c1"
test("updateComment sends commentUpdate with the id and body", …);     // variables { id: "c1", input: { body: "new" } }
test("postActivity with options sends the select signal", …);
  // content { type: "elicitation", body }, signal "select", signalMetadata { options: [{ label: "Take all my picks", value: "Take all my picks" }] }
test("getSession gives each message its time and lists REPLY_TAKEN thoughts as taken", …);
  // a thought "Got your reply. Picking it up." at T → taken [T]; any other thought is ignored; messages[0].at === its createdAt
```
- [ ] **Step 2: Run** `node --import tsx --test test/linear.test.ts` → the 4 new tests FAIL.
- [ ] **Step 3: Implement.**
  - Add `id` to the comments query and map.
  - Add `updateComment` and bind it.
  - Extend `postActivity`.
  - Add `... on AgentActivityThoughtContent { body }` to the query, keeping thoughts out of `messages`.
  - Update every fixture that builds `messages` or `comments`.
- [ ] **Step 4: Run** `npm test && npm run typecheck && npx wrangler deploy --dry-run` → PASS, and the worker still bundles.
- [ ] **Step 5: Commit:** `git commit -am "Linear: comment ids and edits, select options, session message times"`.

---

### Task 4: Board text and the decision ledger

**Files:**
- Modify: `src/voice.ts`
- Create: `src/ledger.ts`
- Test: `test/voice.test.ts`, `test/ledger.test.ts`

**Interfaces:**
- Consumes: `Linear.updateComment`, `Linear.postComment`, and `Ticket.comments[].id` (Task 3). `PlanStep` from `agent-session.ts`. `ReviewEnd` from `stations/review.ts`.
- Produces (voice.ts):
```ts
export const HEADLINE_MAX = 80;
export const STEP_MAX = 120;
export const DECISION = { open: "You decide", yours: "You decided", mine: "I decided" };
export const DECIDE_RULE = "Reply about any you want to change. The rest go with my picks.";
export const TAKE_ALL = "Take all my picks";
export const HEADLINE: {
  reading: string;                                  // "Reading the ticket and the code"
  building(doing: string): string;                  // "Building: " + doing with its first letter lower-cased
  decide(n: number, until: string): string;         // "You decide: 2 decisions before I build. I'm here until 13:10 UTC"
  decideLater(n: number): string;                   // "You decide: 2 decisions before I build. Reply any time"
  prReady(phrase: string): string;                  // "PR ready: " + phrase
  triaged(phrase: string): string;                  // "Triaged: " + phrase
  answered: string;                                 // "Answered in the thread"
  stopped: string;                                  // "Stopped"
  failed: string;                                   // "Failed. The last message says why"
};
export function decideBody(lead: string, open: { text: string; why: string }[]): string; // lead, "1. text: why" lines, DECIDE_RULE
export function reviewStep(r: ReviewEnd): string;   // "Review passed first round" | "Review passed after N rounds" | "Review: N findings left open, listed in the PR" | "Review didn't run"
export const reviewOpenNote: (n: number) => string; // "The review left N findings open. They're listed in the PR."
```
- Produces (ledger.ts):
```ts
export const LEDGER_HEADER = "*Decisions*";
export const decisionSchema = z.object({
  by: z.enum(["you", "me"]), open: z.boolean().default(false),
  text: z.string().min(1).max(200), why: z.string().min(1).max(300), where: z.string().max(200).optional(),
});
export type Decision = z.infer<typeof decisionSchema>;
export function renderLedger(decisions: Decision[], brief: string): string;
export function findLedger(comments: Ticket["comments"], me: string): { id: string; body: string } | null; // the newest own comment starting with LEDGER_HEADER
export function writeLedger(linear: Pick<Linear, "postComment" | "updateComment">, ticket: Pick<Ticket, "id" | "comments">, me: string, body: string,
  knownId?: string | null): Promise<string>; // updates knownId ?? findLedger(...)?.id, else posts; returns the comment id
export function planEntries(decisions: Decision[]): PlanStep[];
```
`renderLedger` output, exactly:
```
*Decisions*

- You decided: <text>. <why>
- I decided: <text>. <why> (<where>)
- Open: <text>. <why>

+++ Brief
<brief>
+++
```
Open decisions use `Open:`. A decision without `where` has no parentheses. With no decisions, the list is replaced by `No decisions yet.`

`planEntries`:
- an open "you" decision becomes `You decide: <text>`: the first one `inProgress`, the rest `pending`;
- an answered "you" decision becomes `You decided: <text>`, `completed`;
- a "me" decision becomes `I decided: <text>`, `completed`;
- each entry is cut to `STEP_MAX` with a trailing `…`.

- [ ] **Step 1: Write the failing tests.**
  - `test/ledger.test.ts`:
    - `renderLedger matches the fixed shape` (the exact string above for one decision of each kind);
    - `findLedger takes the newest own ledger and ignores other authors`;
    - `writeLedger updates the found comment instead of posting`;
    - `writeLedger posts when there is none`;
    - `writeLedger with a known id updates it even when the comments are stale`;
    - `planEntries: statuses, words and the 120-character cut`.
  - `test/voice.test.ts`:
    - `HEADLINE frames fit 80 characters with a 40-character phrase`;
    - `decideBody numbers the decisions and ends with the rule line`;
    - `reviewStep for approved, approved after 2, open, not run`.
  - These extend the existing no-emoji/no-apology checks to the new text.
- [ ] **Step 2: Run** `node --import tsx --test test/ledger.test.ts test/voice.test.ts` → FAIL.
- [ ] **Step 3: Implement** in `src/voice.ts` and `src/ledger.ts`. `ledger.ts` imports `Linear` as a type only.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit:** `git commit -m "Add the board's text and the decision ledger"`.

---

### Task 5: Progress shows the job card

**Files:**
- Modify: `src/progress.ts`
- Test: `test/progress.test.ts`

**Interfaces:**
- Consumes: `HEADLINE`, `HEADLINE_MAX`, `STEP_MAX` (Task 4).
- Produces new `Progress` methods. The existing ones stay for `ship-spec`.
```ts
followTodos(): void;                         // from now on live() maps TodoWrite to the steps and the headline
tail(entries: PlanStep[]): Promise<void>;    // entries shown after the agent's steps; sends the plan
headline(text: string): Promise<void>;       // summary() capped at HEADLINE_MAX with "…"; skips a repeat of the last value
onFirstWrite(fn: () => void): void;          // fn runs once, on the first Edit, MultiEdit, Write or NotebookEdit tool use
```
- Behaviour when following to-dos:
  - A `TodoWrite` line's `input.todos` (`{ content, status, activeForm }[]`) replaces the steps.
  - Statuses map `pending → pending`, `in_progress → inProgress`, `completed → completed`.
  - The content is redacted and cut to `STEP_MAX`.
  - The plan sent is `[...steps, ...tail]`.
  - The headline becomes `HEADLINE.building(activeForm of the in_progress todo)` when that todo changes.
  - `TodoWrite` lines still don't post a live line. Plan sends go through the ordered queue.

- [ ] **Step 1: Write the failing tests** in `test/progress.test.ts`:
```ts
test("TodoWrite becomes the plan's steps, followed by the tail", …);
  // tail([{content:"You decide: x", status:"inProgress"}]); TodoWrite [{content:"Add shout", status:"completed"},{content:"Write tests",status:"in_progress",activeForm:"Writing tests"}]
  // → setPlan [{Add shout,completed},{Write tests,inProgress},{You decide: x,inProgress}]
test("the headline follows the in-progress to-do", …);       // setSummary "Building: writing tests"
test("a step longer than 120 characters is cut and a secret in it is redacted", …);
test("no TodoWrite: plan holds only the tail", …);           // Review Focus 1
test("headline is capped at 80 characters and not resent when unchanged", …);
test("onFirstWrite fires once for the first Edit and never for Read", …);
test("without followTodos, TodoWrite changes nothing", …);    // spec builders
```
- [ ] **Step 2: Run** `node --import tsx --test test/progress.test.ts` → the new tests FAIL.
- [ ] **Step 3: Implement** in `createProgress`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit:** `git commit -am "Progress: the job card's steps, tail and headline"`.

---

### Task 6: Sessions in the sandbox: capture the id and resume

**Files:**
- Create: `src/stream.ts`
- Modify: `src/sandbox.ts` (`Box`, `JobSandbox`, `stationsIn`), `src/main.ts:103-133` (`openSandbox`)
- Test: `test/stream.test.ts`, `test/sandbox.test.ts`

**Interfaces:**
- Produces:
```ts
// stream.ts
export function sessionIdOf(line: string): string | null;     // `session_id` from any stream-json line, else null
export function assistantText(lines: string[]): string;       // the text blocks of every assistant line, joined with "\n"
// sandbox.ts
export type Box = {
  run(o: { model: string; prompt: string; idleTimeoutSeconds: number; signal: AbortSignal }): Promise<{ stdout: string; sessionId: string | null }>;
  resume(o: { model: string; sessionId: string; prompt: string; idleTimeoutSeconds: number; signal: AbortSignal }): Promise<{ stdout: string; sessionId: string | null }>;
  exec(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  close(): Promise<{ preservedWorktreePath?: string }>;
};
export type JobSandbox = {
  run<T>(station: Station<T>, a: AgentInput): Promise<T>;
  session<T>(station: Station<T>, a: AgentInput & { resume?: string }): Promise<{ result: T; sessionId: string | null }>;
  close(): Promise<void>;
};
```
- `session` switches stations exactly as `run` does: `switchTo` on a later station, which never touches `~/.claude/projects`. It then calls `box.resume` when `a.resume` is set, else `box.run`, and extracts the result the same way, with evidence on failure.
- `session` throws `SafeError("Unsafe session id")` unless `a.resume` matches the UUID regex.
- `stationsIn` gains `runWork` in Task 7.
- `main.ts` `run`: also collect `sessionIdOf` from the raw lines it already receives.
- `main.ts` `resume`:
  - Run `sandbox.exec(cmd, { stdin: prompt, onLine })`, where `cmd = "timeout " + idleTimeoutSeconds + " claude --print --verbose --dangerously-skip-permissions --output-format stream-json --model " + sh(model) + " --resume " + sh(sessionId)`. Copy the flags from sandcastle's own command (`node_modules/@ai-hero/sandcastle/dist/chunk-HR6542OL.js:1218-1224`).
  - `onLine` feeds `progress.live` and collects the lines. `stdout = assistantText(lines)`.
  - On `signal` abort, run `exec("pkill -f -- " + sh("--resume " + sessionId))`.
  - Pass `CLAUDE_CODE_OAUTH_TOKEN` exactly as the sandbox env already does. Never put it in the command.
  - Mark it `// ponytail: kill by command line; a process-group kill if pkill proves unreliable`.

- [ ] **Step 1: Write the failing tests.**
  - `test/stream.test.ts`:
    - `sessionIdOf reads init and result lines and ignores others`;
    - `assistantText joins text blocks and skips tool_use`.
  - `test/sandbox.test.ts`:
    - `session returns the box's session id`;
    - `session with resume calls box.resume with the id and never box.run`;
    - `session rejects a resume id that is not a UUID`;
    - `a resumed session after another station still resets the worktree first`.
- [ ] **Step 2: Run** `node --import tsx --test test/stream.test.ts test/sandbox.test.ts` → FAIL.
- [ ] **Step 3: Implement** `stream.ts`, `JobSandbox.session`, `Box.resume`, and the `main.ts` binding. Update the test fakes' `Box` to the new shape.
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit:** `git commit -am "Sandbox: capture the session id and resume a session in place"`.

---

### Task 7: The work station and its prompts

**Files:**
- Create: `src/stations/work.ts`, `prompts/work.md`, `prompts/reply.md`, `prompts/fix.md`
- Modify: `prompts/persona.md` (add a "## Budgets" section with the Global Constraints' budgets, so every prompt carries them)
- Modify: `src/prompt.ts` (templates, three builders), `src/sandbox.ts` (`stationsIn`), `src/stations/implement.ts` (`countWork` takes a `Pick`)
- Test: `test/stations/work.test.ts`, `test/prompt.test.ts`

**Interfaces:**
- Consumes:
  - `decisionSchema` (Task 4);
  - `JobSandbox.session` (Task 6);
  - `chooseBranch`, `checkSchema`, `WONTFIX_WHY` (`outcome.ts`);
  - `countWork(git, work: Pick<Work, "start" | "choice" | "newCommits" | "toDeliver" | "error">, base, log)` (changed signature);
  - `latestProposalOrBrief` (`stations/triage.ts`).
- Produces:
```ts
export const WORK_MODEL = "claude-opus-5-5";
export const WORK_TIMEOUT_MS = 120 * 60_000;
export const REPLY_TIMEOUT_MS = 60 * 60_000;
const text = z.string().min(1);
const decisions = z.array(decisionSchema).max(12).default([]);
export const workSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("answer"), answer: text, decisions }),
  z.object({ status: z.literal("verdict"), verdict: z.enum(["ready", "needs-info", "human", "wontfix"]), why: z.enum(WONTFIX_WHY).optional(),
    headline: z.string().min(1).max(60), message: text, brief: text, decisions }),
  z.object({ status: z.literal("ask"), lead: text, brief: text, decisions })
    .refine((r) => { const n = r.decisions.filter((d) => d.by === "you" && d.open).length; return n >= 1 && n <= 5; }),
  z.object({ status: z.literal("done"), headline: z.string().min(1).max(60), summary: text, checks: z.array(checkSchema).default([]),
    brief: text, decisions }),
]);
export type WorkResult = z.infer<typeof workSchema>;
export const WORK_STATION: Station<WorkResult>;   // { name: "work", model: WORK_MODEL, schema: workSchema, timeoutMs: WORK_TIMEOUT_MS }
export type WorkRun = Omit<Work, "result"> & { result?: WorkResult; sessionId: string | null };
export function work(ticket: Ticket, kit: Kit,
  deps: { git: Pick<GitDeps, "lookBranch" | "prepareBranch" | "head" | "countCommits">;
          runWork(a: AgentInput & { resume?: string }): Promise<{ result: WorkResult; sessionId: string | null }> },
  isStopped: () => Promise<boolean>,
  o: { inTriage: boolean; ledger: string | null; request: string | null }): Promise<WorkRun>;
export function resumeWork(kit: Kit, deps: Pick<Parameters<typeof work>[2], "runWork">,
  o: { branch: string; sessionId: string; prompt: string; limitMs: number }): Promise<{ result: WorkResult; sessionId: string | null }>;
export function asLoopResult(r: WorkResult): z.infer<typeof resultSchema>;
  // done → { status: "done", summary, checks }; ask → { status: "blocked", question: decideBody(lead, open) }; answer/verdict → blocked with answer/message
// prompt.ts
export function buildWorkPrompt(ticket: Ticket, messages: { from: "person" | "agent"; body: string }[], me: string,
  o: { inTriage: boolean; ledger: string | null; request: string | null }): string;
export function buildReplyPrompt(reply: string): string;
export function buildFixPrompt(findings: Finding[]): string;
```
- `work()` mirrors `implement()` without the spec `base` path:
  1. `chooseBranch` → `prepareBranch`.
  2. `kit.watch(branch, buildWorkPrompt(...), WORK_TIMEOUT_MS, (a) => deps.runWork(a))`. `kit.watch` returns the `{ result, sessionId }` pair.
  3. `isStopped`.
  4. `countWork`.
- `resumeWork` calls `kit.watch(o.branch, o.prompt, o.limitMs, (a) => deps.runWork({ ...a, resume: o.sessionId }))`.
- `stationsIn` gains `runWork: (a) => sandbox.session(WORK_STATION, a)`.
- **`prompts/work.md` must contain** (the implementer writes the prose in the persona's voice):
  1. The rules kept from `prompts/implement.md`: no Linear, push or PR; repo docs and checks; reproduce bugs first; test first; never weaken a test; change only what the work needs; commit when done; the data-section disclaimer.
  2. What decides what to do, in the spec's order:
     - the REQUEST in the person's words ("triage this" → triage only; "implement/build this, go" → build and record would-be-owner decisions as `by: "me"`; "what do you think / trade-offs" → `answer`, no code, no commits);
     - then TICKET STATE (`Triage` with no request → triage only, returning `verdict`);
     - then judgment between just do it, build and flag, and think together.
  3. The spec's decision test, verbatim from its "A decision is Amit's when…" paragraph, written persona-neutrally as "the person's".
  4. The ledger is settled: decisions in LEDGER are not re-asked, and an answered one becomes `by: "you", open: false` with the answer as `text`. Every result carries the full cumulative `decisions` list and an updated `brief`, the restart notes for a fresh agent, kept under about 300 words.
  5. A reply about some decisions leaves the others at the agent's pick. "Take all my picks" accepts all.
  6. Steps: use `TodoWrite`, with at most 6 to-dos written as the ticket's own steps in its words. When one is done, rewrite its `content` with the result ("shout() added to src/greet.ts, built on greet()"). `activeForm` is present tense.
  7. Decision records in the repo follow the repo's own convention (`CLAUDE.md`/`AGENTS.md`, existing ADRs or specs). Never create a new folder or format.
  8. Budgets: `headline` ≤ 60 characters (it is prefixed); `summary` is the hand-off, ≤ 3 short paragraphs with no headings, naming the "I decided" calls in one line each and anything not checked; `lead` is one line; each decision's `text` is one line.
  9. RESULT FORMAT with one `<result>` example per status, and the persona via `{{PERSONA}}`.

  Placeholders: `IDENTIFIER URL TITLE DESCRIPTION COMMENTS EARLIER_MESSAGES REQUEST TICKET_STATE LEDGER PERSONA`.
  - `LEDGER` is the ledger body. Without one, it is the latest old brief or proposal (in-flight tickets). Without either, `No ledger yet.`
  - `REQUEST` is the request or `No request in words.`
  - `TICKET_STATE` is `Triage` or `Not in Triage`.
- `prompts/reply.md`: "The person replied in the session:" + `{{REPLY}}`. Continue from where you stopped, apply point 5 above, and end with a `<result>` as before.
- `prompts/fix.md`: "A reviewer found these problems in your work on this branch:" + `{{FINDINGS}}` (the existing `findingList` shape). Fix each and change nothing else. A finding you are sure is wrong stays, with why in `summary`. End with a `done` result.

- [ ] **Step 1: Write the failing tests.**
  - `test/stations/work.test.ts`:
    - `workSchema rejects ask with no open decision of the person's`;
    - `workSchema rejects ask with six`;
    - `workSchema rejects done without a headline`;
    - `work() returns the result, the session id and the commit counts`;
    - `work() marks a stop`;
    - `resumeWork passes the session id as resume`;
    - `asLoopResult maps ask to a blocked question built by decideBody`.
  - `test/prompt.test.ts`:
    - `buildWorkPrompt keeps ticket text verbatim` (with `$(id)` and `` !`id` ``);
    - `buildWorkPrompt fills LEDGER, REQUEST and TICKET_STATE`;
    - `buildWorkPrompt falls back to the latest old brief when no ledger exists`;
    - `buildWorkPrompt with a ledger holding open decisions and the request "Take all my picks"` (Review Focus 4);
    - `buildReplyPrompt keeps the reply verbatim`;
    - `buildFixPrompt numbers the findings`.
- [ ] **Step 2: Run** `node --import tsx --test test/stations/work.test.ts test/prompt.test.ts` → FAIL.
- [ ] **Step 3: Implement** the station, the three templates, and the builders (the `templates` map gains `work`, `reply`, `fix`).
- [ ] **Step 4: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit:** `git commit -am "Add the work station and its prompts"`.

---

### Task 8: Split the review loop so a fix round can resume

**Files:**
- Modify: `src/lines/review-loop.ts`
- Test: `test/lines/review-loop.test.ts`

**Interfaces:**
- Produces:
```ts
export function reviewAndFix(ticket: Ticket, kit: Kit, deps: Omit<LoopDeps, "runImplement">, isStopped: () => Promise<boolean>,
  work: Work, o: { base?: string; extra?: PromptExtra; deadline: number; now(): number;
                   fix(findings: Finding[], limitMs: number): Promise<Result> }): Promise<Built>;
```
`buildAndReview` keeps its signature. It becomes `implement(...)`, then `reviewAndFix(..., { ...o, fix: (f, ms) => fix(ticket, kit, deps, { branch, findings: f, extra: o.extra, limitMs: ms }) })`.

- [ ] **Step 1: Write the failing test.** `reviewAndFix calls o.fix with the blocking findings and FIX_TIMEOUT_MS, then re-reviews the fix's commits`.
- [ ] **Step 2: Run** `node --import tsx --test test/lines/review-loop.test.ts` → FAIL (no export).
- [ ] **Step 3: Implement** by moving the loop body out of `buildAndReview` unchanged.
- [ ] **Step 4: Run** `npm test` → PASS. Every existing review-loop and spec test passes unchanged.
- [ ] **Step 5: Commit:** `git commit -am "Review loop: take the fix round as a function"`.

---

### Task 9: Linger and the already-taken rule

**Files:**
- Create: `src/lines/linger.ts`
- Test: `test/lines/linger.test.ts`

**Interfaces:**
- Consumes: `getSession` shape (Task 3), `sessionStopped` (`foreman.ts`).
- Produces:
```ts
export const LINGER_POLL_MS = 5_000;
export const MATCH_MS = 5_000; // a request's webhook time vs. its prompt activity's time
type Session = Awaited<ReturnType<Linear["getSession"]>>;
export function waitForReply(o: { getSession(): Promise<Session>; since: string; requestedAt: string; until: number;
  now(): number; sleep(ms: number): Promise<void> }):
  Promise<{ kind: "reply"; body: string; at: string } | { kind: "stopped" } | { kind: "timeout" }>;
export function alreadyTaken(s: Pick<Session, "messages" | "taken">, requestedAt: string): boolean;
```
- `waitForReply` polls every `LINGER_POLL_MS` until `now() >= until`. It returns the first person message with `at > since`. A stop or dismissal after `requestedAt` returns `stopped` (`sessionStopped`). A failed poll is retried on the next tick.
- `alreadyTaken`:
  1. Let `P` be the first person message with `at >= requestedAt - MATCH_MS`. If there is none, return false.
  2. Let `N` be the next person message after `P`.
  3. Return true iff some `t` in `taken` has `P.at <= t < (N?.at ?? ∞)`.

- [ ] **Step 1: Write the failing tests:**
  - `waitForReply returns the first reply after since and ignores older messages`;
  - `waitForReply returns stopped on a stop after the request`;
  - `waitForReply times out at until`;
  - `waitForReply survives a failed poll`;
  - `alreadyTaken is true for a reply the linger took`;
  - `alreadyTaken is false for a reply sent while the resumed session worked` (Review Focus 2: reply R1 taken, R2 later with no taken thought → false for R2's requestedAt);
  - `alreadyTaken is false with no person message`.
- [ ] **Step 2: Run** `node --import tsx --test test/lines/linger.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit:** `git commit -m "Add the linger and the already-taken rule"`.

---

### Task 10: `ship-ticket` runs the working session, and the job wiring

**Files:**
- Modify: `src/lines/ship-ticket.ts` (rewrite the body after the stop check), `src/main.ts` (deps), `src/worker.ts` (post the `dispatched` acknowledgement with `ephemeral: true`, so it leaves no permanent line; test in `test/worker.test.ts`), `src/voice.ts` (delete ticket-only text that is now unused: `TICKET_PLAN`, `IMPLEMENTED`, `started`, `withReview`, and the `closing` cases nothing calls), `.github/workflows/run.yml`, `templates/factory.yml`
- Test: `test/lines/ship-ticket.test.ts`, `test/voice.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 3–9.
- Produces:
  - `ShipTicketDeps` has `runWork(a: AgentInput & { resume?: string }): Promise<{ result: WorkResult; sessionId: string | null }>` in place of `runTriage`/`runImplement`, plus `lingerMs: number` and `sleep(ms: number): Promise<void>`.
  - `ShipTicketResult = "done" | "skipped" | "asked" | "answered" | "triaged" | "stopped" | "failed"`.
- The flow, in order:
  1. Keep today's preamble: conditions, repo, `leftStartedAfter`, and stopped-since.
  2. Then `if (alreadyTaken(session, requestedAt)) return skip("the reply was already answered")`.
  3. Write the run state, `addEyes`, the Run link, `headline(HEADLINE.reading)`, `followTodos()`. Then `onFirstWrite(() => queue setState(inProgress))`, recording that it moved.
  4. `request` is the last person message if its `at >= requestedAt - MATCH_MS`, else null. `ledger` is `findLedger(...)?.body ?? null`. `inTriage` is `ticket.state.type === "triage"`. Run `work(...)`.
  5. Loop on the result:
     - **`ask`:**
       - Push any new commits (today's partial-push path).
       - `writeLedger(renderLedger(decisions, brief))`, keeping the returned id for later writes in this run.
       - `tail(planEntries(decisions))`.
       - Post the elicitation `decideBody(lead, open)` with `options: [{ label: TAKE_ALL, value: TAKE_ALL }]`.
       - If it moved to In Progress, `leaveInProgress(..., todoStateId)`.
       - `headline(HEADLINE.decide(open.length, HH:MM UTC of now+lingerMs))`.
       - `waitForReply({ since: <elicitation time>, until: now + lingerMs, ... })`.
       - On `reply`: post the permanent thought `REPLY_TAKEN`, `headline(HEADLINE.reading)`, `resumeWork(buildReplyPrompt(body), REPLY_TIMEOUT_MS)`, and loop.
       - On `stopped`: outcome stopped.
       - On `timeout`: `headline(HEADLINE.decideLater(n))`. The result is `asked`.
     - **`answer`:**
       - Post a `response` with the answer.
       - Write the ledger only if `decisions` is non-empty.
       - `headline(HEADLINE.answered)`. No state change, no push. The result is `answered`.
     - **`verdict`:**
       - `writeLedger`.
       - `needs-info` → an `elicitation` with `message`. Anything else → a `response` with `message`.
       - `ready`/`human`/`wontfix` → the graduate state (today's rule) if it is in Triage. `human`/`wontfix` remove the delegate.
       - `headline(HEADLINE.triaged(headline))`. The result is `triaged`.
     - **`done`:**
       - Run `reviewAndFix` on `{ ...run, result: asLoopResult(run.result) }` (a `Work`), with `fix = (f, ms) => resumeWork(buildFixPrompt(f), ms).then(r => asLoopResult(r.result))`.
       - `tail([...planEntries(decisions), { content: reviewStep(review), status: "completed" }])`.
       - Then today's PR writer (its `brief` is the work result's `brief`), App token, push, and PR create/update, with the Pull request link.
       - `writeLedger`, always on `done`, passing the id returned by any earlier `writeLedger` in this run.
       - `headline(HEADLINE.prReady(headline))`.
       - Hand-off `response` = `summary`, then `reviewOpenNote(n)` when findings are open, the PR line, and `CI_NOTE` when set.
       - Move to In Review.
     - **Errors, stop, no result, push or PR failure:** today's reasons and safe notes, posted as one standalone `error` or stopped `response`. `headline(HEADLINE.failed | HEADLINE.stopped)`.
  6. `progress.end()`, restore or leave state as today, and write `reported: true`.
- `main.ts`:
  - `lingerMs = z.coerce.number().int().min(0).max(60).default(15).parse(process.env.FACTORY_LINGER_MINUTES) * 60_000`;
  - `sleep = (ms) => new Promise((r) => setTimeout(r, ms))`.
- `run.yml`: `workflow_call.inputs.linger-minutes: { type: number, required: false, default: 15 }`, passed to the start job's run step as `env: FACTORY_LINGER_MINUTES: ${{ inputs.linger-minutes }}`.
- `templates/factory.yml`: add `with: { linger-minutes: 15 }` and a one-line comment.

- [ ] **Step 1: Rewrite the fixtures** in `test/lines/ship-ticket.test.ts`: `runWork` replaces `runTriage`/`runImplement`, and a fake session supplies `messages`/`taken`. Keep every delivery-path test (push failure, PR failure, workflow patch note, CI note, App token, stop paths), adapted to `done` results.
- [ ] **Step 2: Write the failing tests:**
```ts
test("just do it: the only thread post is the hand-off, the plan comes from TodoWrite, the ticket ends In Review", …);
  // activities of type response/elicitation/error: exactly 1; no TRIAGED/IMPLEMENTED milestones; setSummary last value starts "PR ready: "
test("build and flag: I decided entries in the plan, the ledger comment written once, the hand-off names the calls", …);
test("ask, reply within the linger: one elicitation with Take all my picks, REPLY_TAKEN, resume with the reply, then done", …);
  // runWork second call has resume === first sessionId and prompt containing the reply verbatim; setState back to Todo before waiting
test("ask, no reply: headline says reply any time, result asked, partial commits pushed, state restored", …);
test("stop during the linger: stopped message, no resume, state restored", …);              // Review Focus 5
test("discuss: answer posted as one response, no state change, no push, no ledger", …);
test("triage only in Triage: needs-info is an elicitation and the ticket stays in Triage", …);
test("triage only in Triage: ready moves the ticket to the triaged state and builds nothing", …);
test("wontfix removes the delegate", …);
test("reply after the linger restarts from the ledger", …);                                   // Review Focus 4: buildWorkPrompt gets the ledger body and request
test("a reply the linger already took is skipped with no writes", …);
test("the first file edit moves the ticket to In Progress once", …);
test("a review fix round resumes the working session", …);                                    // runWork called with resume and a prompt from buildFixPrompt
```
- [ ] **Step 3: Run** `node --import tsx --test test/lines/ship-ticket.test.ts` → FAIL.
- [ ] **Step 4: Implement** the flow, `main.ts`, `run.yml` and `templates/factory.yml`. Delete the unused voice exports and their tests.
- [ ] **Step 5: Run** `npm test && npm run typecheck && npx wrangler deploy --dry-run && actionlint` → PASS. `actionlint` shows only its known complaints.
- [ ] **Step 6: Commit:** `git commit -am "ship-ticket: one working session, the job card, the ledger and the linger"`.

---

### Task 11: End-to-end scenarios

**Files:**
- Modify: `src/e2e/scenarios/single-ticket.ts`, `src/e2e/scenarios/index.ts`, `src/e2e/linear-client.ts`
- Create: `src/e2e/scenarios/decide.ts`
- Test: `test/e2e/single-ticket.test.ts`, `test/e2e/suite.test.ts`

**Interfaces:**
- Produces: `E2eLinear.replyInSession(issueId: string, body: string): Promise<void>`. It posts a comment whose `parentId` is the thread root that starts with "This thread is for an agent session" (the BAZ-155 spike showed this reaches the session at once).

- [ ] **Step 1: Update `single-ticket`.** It asserts:
  - no comment starting `*Triage note*`;
  - exactly one Hopper reply in the session thread;
  - the PR is open.

  Update its unit test.
- [ ] **Step 2: Add `decide`.**
  - The description asks to choose between two named options, says the choice is the person's, and is hard to undo.
  - Delegate the ticket. Wait for an elicitation. `replyInSession(id, "Take all my picks")` within 2 minutes.
  - Assert:
    - the same run posts `REPLY_TAKEN` and opens a PR;
    - the run the reply queued ends `Result: skipped`;
    - the ledger comment exists and lists `You decided:`.

  Register it in `index.ts`, with a unit test using the existing fakes.
- [ ] **Step 3: Run** `npm test` → PASS. Then `npm run e2e -- --ref <this branch>` on demand (`docs/setup.md`) → both scenarios pass.
- [ ] **Step 4: Commit:** `git commit -am "e2e: single ticket without a brief, and a decision round"`.

---

### Task 12: Docs

**Files:**
- Modify: `ARCHITECTURE.md`, `GLOSSARY.md`, `docs/setup.md`, `docs/verify-first.md`, `README.md`

- [ ] **Step 1: `ARCHITECTURE.md`.** Replace the `ship-ticket` box and paragraph: the work station, the review loop with resumed fixes, the PR, the linger, the already-taken rule. Rewrite the progress paragraph for tickets: headline, steps from to-dos, tail, no milestones.
- [ ] **Step 2: `GLOSSARY.md`.** Add *Working session*, *Job card*, *Ledger*, *Mode* (just do it / build and flag / think together), *Linger*. Mark *Decision Gate* as spec-only.
- [ ] **Step 3: `docs/setup.md`.** Rewrite the single-ticket behaviour table (intent by words, Triage state, modes, the three kinds of post, the linger) and document the `linger-minutes` input. Update the README's flow paragraph to match.
- [ ] **Step 4: `docs/verify-first.md`.** Add rows, each `not tested` until run:
  - resume after the reviewer's station reset;
  - reply within the linger;
  - reply after the linger;
  - the queued duplicate skipped;
  - `pkill` stops a resumed session;
  - discuss mode on a real ticket.
- [ ] **Step 5: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 6: Commit:** `git commit -am "Docs: session-first tickets"`.
