# Research: carrying one Claude Code conversation across Actions jobs

2026-12-05. Input for the open fork in the conversation design: when the owner replies **after** the job that asked the question has ended, does the next job start a fresh agent from a written record (**option A**: the ticket, a decisions ledger comment and the session thread), or resume the saved conversation (**option B**)?

Facts are sourced. **[M]** marks something measured here (probe commands and outputs are in the appendix). **[I]** marks an inference. **[U]** marks something unverified that a spike must settle. Follows `2026-12-04-hopper-architecture-and-cost.md`, sections 5–8.

## Bottom line

1. **B is feasible today, and it is a documented path, not a hack.** Anthropic's SDK docs say: to resume "on a different host (CI workers, ephemeral containers, serverless) … persist `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` from the first run and restore it … before calling `resume`" ([agent-sdk/sessions](https://code.claude.com/docs/en/agent-sdk/sessions.md#resume-across-hosts)). The CLI also takes `--resume <absolute path to a .jsonl>` ([cli-reference](https://code.claude.com/docs/en/cli-reference.md)). Locally, a transcript alone (no `file-history`, `session-env` or other sidecar) resumed from a different directory, and across Claude Code 2.1.290 ↔ 2.1.337 (two months) in both directions **[M]**.
2. **The transcript is an unsigned instruction channel.** Editing a `user` line in a saved transcript made the resumed agent answer from the edit, and it even "corrected" its own earlier reply **[M]**. Whoever can write the stored file can steer an agent that has write tools, network and the Claude token in its env. So B needs authenticated encryption with a key the sandbox never sees. `LINEAR_CLIENT_SECRET` fits (every factory has it, `secrets.ts` keeps it out of the sandbox). The Claude token does not (the sandbox gets it, `src/main.ts:114`).
3. **Read it out through the sandbox, never through sandcastle's copy.** Sandcastle's capture is `fs.copyFile` on the host against the sandbox home's host path, so a symlink planted in the sandbox resolves on the host. Its resume path writes back the same way. `sandbox.exec("… | base64")` reads inside the bwrap namespace, where a symlink can only reach what the agent could already read. Write it back with `exec(…, { stdin })`. The transcript also carries the Claude token whenever the agent runs `env`/`printenv` **[M]**, plus repo content, ticket text and the owner's Anthropic account and org UUIDs **[M]**. Redact before storing.
4. **Store it in Linear, encrypted.** A private upload on the issue's workspace needs no new secret, no new permission and no paid service, and its audience is the same as the session that already holds diagnostics. Actions cache is out (anyone who can open a PR can read it). Actions artifacts and a git ref work only as ciphertext and need small setup changes. The worker (KV over OIDC) works but adds the most setup.
5. **Cost hinges on the 1-hour prompt cache.** On a subscription, Claude Code caches the main conversation for 1 h ([prompt-caching](https://code.claude.com/docs/en/prompt-caching.md#which-ttl-each-request-gets)), and a resume from another directory still read 20,921 cached tokens **[M]**. Within the hour and on the same Claude Code version, B costs almost nothing. After the hour, or after a version change (cache read 0 **[M]**), the first resumed turn re-sends the whole context as a 2× cache write. That is about $1.20 at list price for a 150k-token context on Opus 5.5 **[I]**, roughly what A spends re-orienting. Compacting at the end of the job, while the cache is warm, bounds that cost; `/compact` works in `-p` mode **[M]**.
6. **Recommendation: B with automatic fallback to A, and A built first.** A's inputs (the ledger, the thread) are needed anyway as the fallback, and Anthropic itself calls "pass results into a fresh session" "often more robust than shipping transcript files around". B is then an optimisation, tried only when an authenticated transcript exists and resumes cleanly. Whether B is worth its code depends on spike 1 (section 11): context size and answer quality on a real ticket.

## 1. The question and the constraints it inherits

- Today the sandbox's home, including `~/.claude/projects`, is a temp dir on the runner that sandcastle deletes on `close()` (`removePrivateDirs`, `@ai-hero/sandcastle@0.16.1` `dist/sandboxes/bwrap.js:117-135`, `:261-272`). When the job ends, the conversation is gone.
- `captureSessions: false` stays (`src/main.ts:123-124`, `CLAUDE.md` "The sandbox"). Section 3 shows why, and that B doesn't need it.
- The spike proved resume inside the **same live** sandbox: `claude -p --continue` through `sandbox.exec` answered in 2.1 s (`docs/verify-first.md:181`; `2026-12-04-hopper-architecture-and-cost.md:225`). B moves that across jobs.
- Jobs of one ticket never overlap: `concurrency: group: factory-${issueId}`, `queue: max` (`.github/workflows/run.yml:22-25`). So one ticket never has two jobs resuming the same transcript.
- Every job installs the **latest** Claude Code: `npm install -g @anthropic-ai/claude-code pnpm` (`.github/actions/setup/action.yml:24`). Releases come almost daily: 15 versions from 2.1.323 (2026-11-12) to 2.1.337 (2026-12-04) (`npm view @anthropic-ai/claude-code time`) **[M]**. So the job that resumes usually runs a newer Claude Code than the job that saved.

## 2. What Claude Code stores, and what resume needs

### Files

| Path under `~/.claude/` | What | Needed to resume? |
|---|---|---|
| `projects/<project>/<session>.jsonl` | "Conversation transcript: messages, tool calls, and tool results, plus the system prompt, tool definitions, and parameters of the requests Claude Code sent the model" ([claude-directory](https://code.claude.com/docs/en/claude-directory.md#cleaned-up-automatically)) | **Yes, and alone it is enough** **[M]** |
| `projects/<project>/<session>/subagents/` | Subagent transcripts, same format | Only to resume subagents. The SDK store restores them only if the adapter lists subkeys ([session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage.md)) |
| `projects/<project>/<session>/tool-results/` | Large tool outputs spilled to files | No for resume **[I]**. The agent only loses those files if it re-reads one |
| `file-history/<session>/` | Pre-edit snapshots for `/rewind` | No. Rewind is interactive and the repo is in git |
| `session-env/`, `shell-snapshots/`, `tasks/`, `plans/` | Per-session env metadata, Bash shell state, task lists, plan files | No **[M]** (the probe deleted `session-env` and resumed; the others were never written) |

`<project>` is the working directory with non-alphanumerics replaced by `-`, truncated to 200 characters plus a hash when longer ([sessions](https://code.claude.com/docs/en/sessions.md#where-transcripts-are-stored)). Retention is 30 days by default (`cleanupPeriodDays`), which doesn't matter on a runner that is thrown away.

What one transcript holds (2.1.337, a two-turn Haiku probe, 75 lines, 203 KB) **[M]**:

- `user` / `assistant` / `attachment` entries, each with `cwd`, `version`, `gitBranch`, `sessionId`, `entrypoint`;
- `api-request-shape` (43 KB: the recorded system prompt and tools) and `api-request` / `api-request-blob`;
- `session-owner` with the Anthropic `accountUuid` and `organizationUuid`;
- `api-request-route` with `"credential":"login"` (a label, not the token);
- `cost-state`, `last-prompt`, `queue-operation`, `mode`;
- thinking blocks carrying an API `signature`. Nothing else is signed, checksummed or MACed.

### Flags

From [cli-reference](https://code.claude.com/docs/en/cli-reference.md) and [sessions](https://code.claude.com/docs/en/sessions.md):

- `--resume <id>` searches "the current project directory and its git worktrees", then "every other project on this machine" (since v2.1.223). A hand-copied duplicate ID makes it report not found.
- `--resume <absolute path to .jsonl>` resumes that file. **[M]**: from a different cwd, it kept the session id, appended a `cost-state` line to the given file, and wrote the continuation **next to it** as `<session-id>.jsonl`. New turns carry the new `cwd`.
- `--continue` picks the newest session in the current directory. That's fine in a live sandbox, but ambiguous once files are restored, so B should name the session.
- `--session-id <uuid>` fixes the id of a **new** session. `--fork-session` gives a resumed session a new id. B needs neither.
- `--no-session-persistence` turns writing off. It is the opposite of what B needs.
- The system prompt is "built once, on a conversation's first request … and records it in the session. Until the conversation is compacted, every later request uses that recorded prompt, including after you return to the conversation with `--resume`" (cli-reference, "System prompt flags in resumed conversations"). A resumed agent nevertheless reported the **new** cwd as its working directory **[M]**.

### Same cwd, version, machine?

- **Machine:** the errors page says "Claude Code stores transcripts locally, so resume the session on the machine where it ran" ([errors](https://code.claude.com/docs/en/errors.md)). That describes the default; moving the file is the documented way around it.
- **cwd:** the SDK session store wants "a `cwd` matching the original run's", because its key encodes the directory ([session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage.md)). The CLI does not: `--resume <path>` and the cross-project ID search both resumed from another directory **[M]**. For Hopper the cwd is stable anyway: sandcastle puts the worktree at `<repo>/.sandcastle/worktrees/<branch with / → ->` (`dist/chunk-6W6QEGUY.js:963-968`), and the runner workspace path is fixed per repo, so the same ticket branch gives the same path **[I]**.
- **Version:** "The entry format is internal to Claude Code and changes between versions, so scripts that parse these files directly can break on any release" ([sessions](https://code.claude.com/docs/en/sessions.md#where-transcripts-are-stored)). That warns against **parsing**. Resume is Claude Code reading its own format. Measured **[M]**:

  | Saved by | Resumed by | Result | Cache read on resume |
  |---|---|---|---|
  | 2.1.333 | 2.1.337 | answered the codeword | 15,445 |
  | 2.1.337 | 2.1.333 | answered the codeword | 21,063 |
  | 2.1.290 (2026-10-05) | 2.1.337 | answered the codeword | **0** (30,258 re-written) |
  | 2.1.337 | 2.1.290 | answered the codeword | not recorded |

  No compatibility promise is documented. A two-month span working both ways is evidence, not a guarantee.

### Official export, import and remote storage

- `/export` produces "a rendered transcript for a person to read", not something to resume ([sessions](https://code.claude.com/docs/en/sessions.md#export-and-locate-session-data)).
- **Agent SDK `SessionStore`** is the official remote store: `append(key, entries)` and `load(key)`, "so a session created on one host can be resumed on another host running from a matching working directory" ([session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage.md)). On resume the SDK "writes it into a temporary config directory, runs the subprocess with `CLAUDE_CONFIG_DIR` pointing there". That is exactly B's mechanism. Anthropic's hosting guide calls the pattern "hybrid sessions": ephemeral containers that "hydrate from a `SessionStore` on startup and persist updates back" ([hosting](https://code.claude.com/docs/en/agent-sdk/hosting.md#hybrid-sessions)).
- Hopper can't use `SessionStore` as is. Sandcastle drives the CLI inside bwrap, and the SDK would hydrate on the host, outside the sandbox **[I]**. The contract still sets the design: the store is a mirror of the JSONL, and resume means writing the JSONL back and passing the id.
- The same SDK page adds a third option: "**Don't rely on session resume.** Capture the results you need … and pass them into a fresh session's prompt. This is often more robust than shipping transcript files around." That is option A, in Anthropic's own words.

## 3. Getting the file out safely

### Why sandcastle's capture is unsafe

`claudeCode()` defaults `captureSessions` to true (`dist/chunk-HR6542OL.js:1254`). After each run, `captureClaudeSession` calls `readSandboxFile`, which calls `handle.copyFileOut(sandboxPath, tmpPath)` (`:494-506`, `:587-604`). For bwrap, `copyFileOut` is `copyCreatingParents(hostPathOf(sandboxFile), hostPath)` (`dist/sandboxes/bwrap.js:260`), and that is a plain `fs.copyFile` run **on the host** (`dist/chunk-QIE3JQUZ.js:32-35`). `hostPathOf` maps `/home/agent/...` to the sandbox's host temp dir (`bwrap.js:176-187`). If the agent replaces its transcript with a symlink to, say, the runner's `~/.gitconfig` or `/proc/<host pid>/environ`, the host follows the link and copies that file out. The `copyClaudeSessionFile` step then rewrites it and writes it to the host projects dir (`chunk-HR6542OL.js:521-532`). Subagent transcripts go the same way (`:534-569`).

Sandcastle's **resume** path has the mirror-image problem. `resumeClaudeIntoSandbox` → `writeSandboxFile` → `handle.copyFileIn` (`chunk-HR6542OL.js:507-520`, `:570-586`), which is a host-side `fs.copyFile` onto the sandbox home's host path (`bwrap.js:259`). `copyFile` follows a symlink at the destination. In a new job the target repo's install hook (`onSandboxReady`, untrusted repo code) runs before any resume, and could plant that symlink, which turns the resume into a host-file write **[I]**. Sandcastle's `resumeSession` also requires the session file **on the host** (`dist/index.js:39-63`, `:1268-1273`). So B must not use `run({ resumeSession })`.

### Reading through the sandbox instead

`Sandbox.exec(command, { stdin, onLine, cwd })` (`dist/index.d.ts:1047-1062`) runs the command inside the same bwrap namespace (`bwrap.js:246-257`). The mounts are a private `/home/agent` and tmp, read-only system and toolchain dirs, and the worktree, with `--unshare-all`, `--clearenv` and a new `/proc` (`bwrap.js:136-174`). A symlink followed by `cat` inside resolves in that view, so it can only reach files the agent could already `cat` itself. Nothing is gained over what the agent can already do **[I]**.

Two practical details:

- Without `onLine`, `exec` collects stdout unbounded (`new BoundedTail(Infinity)`, `chunk-QIE3JQUZ.js:15`), but it decodes with `chunk.toString()` per chunk (`:18-19`). A multi-byte UTF-8 character split across chunks would be corrupted **[I]**. Pipe through `gzip | base64 -w0`, which also cuts the size about 4× (gzip on the probe: 203 KB → 57 KB; zstd 31 KB **[M]**).
- Extraction must happen before `close()`, which deletes the home (`src/sandbox.ts:92-105`; `bwrap.js:261-272`).

Writing back works the same way: `exec('mkdir -p … && base64 -d | gunzip > "$HOME/.claude/projects/<enc>/<id>.jsonl"', { stdin })`. The write happens inside the namespace, and a planted symlink at worst points the write at something the sandbox can already write.

### What the transcript carries, and redaction

| Content | Evidence | Treatment |
|---|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN`, if the agent prints its env | The sandbox env holds it (`src/main.ts:114`). A fake secret in env, printed with `printenv`, appeared twice in the JSONL (tool result and reply) **[M]** | Redact every value in `secrets.ts` with the existing `redactor()` (`src/diagnostics.ts:11-14`) before encrypting. It matches exact values only: an encoded copy slips through. But an agent that wants the token out already has network (`--share-net`, `bwrap.js:171`), so storage adds no channel that encryption doesn't close **[I]** |
| Repo content (file reads, diffs) | It is the work | Same privacy as the repo. Private-repo code must not land in a store readable by people without repo access unless encrypted |
| Ticket text, owner replies | Prompts | Untrusted. Same privacy as the Linear session |
| The recorded system prompt and tools | `api-request-shape`, 43 KB **[M]** | Harmless. Includes the agent's memory path |
| Anthropic `accountUuid`, `organizationUuid` | `session-owner` entries **[M]** | Identifiers of the owner's Claude account. Keep them out of public storage |
| Signed thinking blocks | `signature` fields **[M]** | Don't edit them. Redaction should touch tool results and text only **[I]** |

`GH_TOKEN`, the Linear secrets and the App key never enter the sandbox: `secrets.ts` deletes them from `process.env` (`src/secrets.ts:3-16`), bwrap starts from `--clearenv`, and `.git/config` has no credentials (`persist-credentials: false`, `run.yml:45`, `:52`).

## 4. Where to keep it between jobs

The bar: no new secret and no paid service per factory (`2026-12-04-hopper-architecture-and-cost.md:16`).

| Store | Confidentiality | Integrity (who could swap or forge) | Size, retention | Setup for a factory |
|---|---|---|---|---|
| **Actions cache** | **Fails.** "Anyone with read access can create a pull request on a repository and access the contents of a cache. Additionally, forks … can access caches on the base branch" ([caching](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)) | `repository_dispatch` may write the default-branch scope, but so may `push`, `workflow_dispatch` and `schedule` runs of any workflow in the repo (same page) | 10 GB per repo; evicted after 7 days unused | None |
| **Actions artifact** | Readable by "anyone with read access to the repository" ([REST](https://docs.github.com/en/rest/actions/artifacts)): everyone, on a public repo. Ciphertext only | Only runs in the repo upload, and Hopper fetches by an id it recorded itself. Fork PR runs upload into their own runs **[I]** | 90 days by default; 1–90 on public repos, up to 400 on private ([retention](https://docs.github.com/en/organizations/managing-organization-settings/configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-organization)) | Cross-run download needs `actions: read`. The caller grants permissions (`templates/factory.yml:5-7`; a called workflow can't raise them, [reusable workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/reusable-workflows)), so every existing caller changes |
| **Git ref** (`refs/hopper/sessions/<issueId>`, encrypted blob) | Public on a public repo (fetchable by ref). Ciphertext only | Anyone with `contents: write`: collaborators, other workflows. AEAD detects edits, not deletion or rollback | GitHub's push limits; kept until deleted | None (`contents: write` already granted) |
| **Linear upload** (`fileUpload`, then reference the asset) | "stored in Linear's private cloud storage … you must authenticate to access these files" ([upload](https://linear.app/developers/how-to-upload-a-file-to-linear), [auth](https://linear.app/developers/file-storage-authentication)). Same audience as the session. Encrypt anyway: workspace members may not have repo access | Workspace members can see a referenced URL, and a member could replace a reference they can edit. AEAD with issue-bound AAD stops swaps | "plan upload limits apply" (schema `fileUpload`). Free plan: **10 MB** per upload; paid: unlimited ([pricing](https://linear.app/pricing.md)). Retention of an **unreferenced** upload **[U]** | **None.** The job already has an app token with `read,write` (`src/linear.ts:5`, `:22`) |
| **Worker + KV/R2/D1**, job authenticated by GitHub OIDC | The owner's Cloudflare account | The worker checks `iss`, `aud`, `repository_id` and `job_workflow_ref` ([OIDC claims](https://docs.github.com/en/actions/reference/security/oidc)). Or, simpler and also without a new secret, an HMAC keyed from `LINEAR_CLIENT_SECRET`, which the worker already holds (`src/worker.ts:13`) **[I]** | KV free tier: 1 GB, 1,000 writes/day, 25 MiB per value ([KV limits](https://developers.cloudflare.com/kv/platform/limits/)); R2 free tier: 10 GB-month ([R2](https://developers.cloudflare.com/r2/pricing/)) | A KV binding in `wrangler.jsonc` (none today) and a redeploy. OIDC also needs `id-token: write` in every caller |

**Ranking for Hopper [I]:** Linear (no setup, private audience), then an artifact (one permission line), then a git ref (no setup, but public ciphertext and clutter in the repo's refs), then the worker (most setup). The cache is rejected.

### Keys

- **Encryption key:** HKDF-SHA256 over `LINEAR_CLIENT_SECRET`, with a fixed `info` such as `hopper/session/v1` and the repo id as salt, then AES-256-GCM from `node:crypto`. No new dependency, no new secret.
  - Every factory has this secret (`run.yml:8-9`, required).
  - It never enters the sandbox.
  - It is high-entropy, and HKDF separates the two uses **[I]**.
  - Rotating the secret makes old transcripts undecryptable. The fallback to A covers that.
- **Rejected keys:**
  - `CLAUDE_CODE_OAUTH_TOKEN`: the agent can read it, so a hostile agent could forge transcripts for other tickets or decrypt them.
  - `FACTORY_APP_PRIVATE_KEY`: optional (`run.yml:14-15`).
- **AAD binding:** repo id, Linear issue id, Linear agent-session id, Claude session id, the Claude Code version, and a sequence number. This stops cross-ticket swaps and replays of another ticket's transcript.
- **Rollback protection:** a store-level attacker could put back an older, valid ciphertext of the **same** ticket. Defeating that needs the latest sequence number or hash kept somewhere only Hopper writes (for example, the job's own Linear activity) **[I]**.
- **What AEAD can't fix:** the job-1 agent can edit its own transcript file before extraction. The transcript is therefore exactly as trusted as the ticket: untrusted input to the next agent, which is no worse than D (linger) today **[I]**.

## 5. Cost and quality: resume or restart

### Mechanics

- "When you resume a session, Claude Code sends the whole conversation again, and the request reads from the cache whatever part of its prefix is unchanged and still within the cache lifetime" ([prompt-caching](https://code.claude.com/docs/en/prompt-caching.md#resuming-a-session)).
- **TTL:** on a subscription within plan usage, the main conversation gets **1 h**. Everything else, and anything billed to usage credits, gets 5 min (same page, "Which TTL each request gets"). Measured: requests wrote `ephemeral_1h_input_tokens`, never 5 m **[M]**.
- **Prices:** 5-minute cache writes cost 1.25× base input, 1-hour writes 2×, reads 0.1× ([platform prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing)).
- **Scope:** caches are per organization ("Different organizations never share caches", same page). The cache lives at Anthropic, not on the machine, so a resume on a new runner within the hour can hit **[I]**. A resume from another cwd did, reading 20,921 tokens **[M]**.
- **Version changes miss:** "A new Claude Code version typically updates the system prompt or tool definitions". The 2.1.290 → 2.1.337 resume read 0 from the cache **[M]**. So B should pin the saved version on resume.
- **Compaction:** auto-compaction caps the context near 400K on 1M-context models ([model-config](https://code.claude.com/docs/en/model-config.md)). Idle compaction (compact before the 1 h cache expires) is interactive-only ([`idleCompaction`](https://code.claude.com/docs/en/settings-reference.md#idlecompaction)), so `-p` never does it for us. "This is why `/compact` costs the most when you resume an old session" (prompt-caching). `claude -p --resume <file> "/compact keep the codeword"` compacted (two `compact_boundary` markers), and the next resume still knew the codeword **[M]**.

### Rough numbers, Opus 5.5 list prices ($4 input, $8 1-h write, $0.20 read, $20 output per M tokens; `2026-12-04-hopper-architecture-and-cost.md:107`) **[I]**

On a subscription these are quota, not dollars, and how tokens map to the 5-hour and weekly limits isn't published **[U]**.

| Context at job end | B, reply within 1 h, same version | B, reply after 1 h or after a version change | B, compacted at job end, then a cold resume |
|---|---|---|---|
| 50k tokens | ~$0.01 | ~$0.40 | ~$0.10–0.20 to compact, then ~$0.25 cold |
| 150k tokens | ~$0.03 | ~$1.20 | same |
| 400k tokens (compaction cap) | ~$0.08 | ~$3.20 | same |

A, for comparison, sends the system prompt and tools again (about 21k tokens measured on a trivial session **[M]**). It adds the ticket, ledger and thread (5–15k **[I]**), then re-reads whatever code it needs. Each new token is a 2× write once, and later turns re-read it at 0.1×. Re-orienting on about 40k tokens of code comes to roughly $0.5–0.8 before any real work **[I]**. So a cold B costs about the same as A at ~100k context, more above that, and far less when warm. How big Hopper's contexts actually get is **[U]**. Local transcripts on this machine (all projects, sizes only, last 30 days, n=622) run p50 0.5 MB, p90 3.9 MB, p99 14.5 MB **[M]**, but bytes include recorded request metadata and are not tokens.

### Quality **[I]**

- **B keeps:** what was tried and rejected, why the agent asked the question, its reading of the code, and its own voice.
- **B also keeps:** noise (exploration, dead ends), and stale file views if the branch or `main` moved between jobs. The resume prompt must say so ("the branch may have changed; re-read before editing").
- **A** sees current state and only what Hopper decided matters. Its quality depends on how good the ledger is. It also stays the safer default under compaction and version churn.

## 6. How others carry context across turns

Mechanisms: **(a)** a live process, **(b)** a restored VM or container, **(c)** the saved conversation resumed, **(d)** a fresh agent that re-reads artifacts.

| Product | Mechanism | Primary source | Limit |
|---|---|---|---|
| **Cyrus** (open source, Linear) | **(c).** It stores the Claude `session_id` for each Linear session in `~/.cyrus/state/edge-worker-state.json` and passes `resume:` to the SDK. When `CYRUS_API_KEY` and `CYRUS_TEAM_ID` are set, it mirrors transcripts to its own hosted store; otherwise it keeps "local JSONL only" | `ceedaragents/cyrus@6c93902`: `packages/core/src/PersistenceManager.ts:94,102,115-129`; `packages/edge-worker/src/AgentSessionManager.ts:270` (`linearSession.claudeSessionId = claudeSystemMessage.session_id`); `packages/edge-worker/src/EdgeWorker.ts:7993-8034`; `packages/claude-runner/src/ClaudeRunner.ts:767-771` (`resume: this.config.resumeSessionId`, `sessionStore`); `EdgeWorker.ts:390`, `HttpSessionStore.ts` | None found. Needs the machine or the hosted store |
| **Claude Code on the web** | **(b)**, then **(c)**: "after a few minutes without activity, a session's VM pauses with its files saved. Your next message restores the same VM." A reclaimed VM is replaced by a fresh one, and "Restored: your conversation history" | [cloud-environments](https://code.claude.com/docs/en/cloud-environments.md); [claude-code-on-the-web](https://code.claude.com/docs/en/claude-code-on-the-web.md) | When a paused VM is reclaimed isn't stated |
| **Devin** | **(b)+(c)**: "Sessions snapshot to disk when they sleep. Everything on disk survives a wake … Running processes do not." Sleeps after 5 min idle by default | [usage](https://docs.devin.ai/admin/billing/usage); [macOS support](https://docs.devin.ai/onboard-devin/environment/macos-support) | "can't be continued after 30 days" ([common issues](https://docs.devin.ai/admin/common-issues)) |
| **Cursor cloud agents** | **(c)**: "Events land as follow-ups in the same conversation, so the agent continues with full context". The agent also "re-reads the source (the PR, thread, or issue) before acting" | [capabilities](https://cursor.com/docs/cloud-agent/capabilities) | Whether the VM is kept between follow-ups **[U]** |
| **Codex cloud** | **(b)** for the environment: "Codex caches container state for up to 12 hours to speed up new chats and follow-ups". That cache is the environment after setup, not the agent's working state | [environments](https://developers.openai.com/codex/cloud/environments) | 12 h. Whether the follow-up keeps the conversation **[U]** |
| **Copilot coding agent** (on Actions) | Each `@copilot` comment "starts a new session", but "Copilot remembers context between sessions for the same pull request, instead of exploring the repository and reading the same files again and again" | [changelog 2025-09-30](https://github.blog/changelog/2025-09-30-copilot-coding-agent-remembers-context-within-the-same-pull-request/); [docs](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/make-changes-to-an-existing-pr) | Whether that is a replayed transcript or a summary is **[U]** |
| **claude-code-action** (on Actions) | **(d)**. It never passes `resume`, rebuilds the prompt from the issue or PR body and comments, and tells the agent "you are on a fresh checkout of the branch". It only outputs `session_id`, "can be used with --resume" | `anthropics/claude-code-action@d305b0f`: `action.yml:193-195`; `base-action/src/run-claude-sdk.ts:276-282`; `src/create-prompt/index.ts:552,558,676-686,879` | — |

**What this says for Hopper [I]:**

- Every product that feels continuous resumes the conversation (c), usually on a kept disk (b). None keeps an idle process alive.
- The only other product on Actions that is documented, Anthropic's own `claude-code-action`, restarts every time (d).
- Copilot, also on Actions, does carry something per PR, so continuity on ephemeral runners is achievable.
- B with a fallback matches Cursor's shape: continue the conversation, and re-read the source before acting.

## 7. The safest concrete design for B

1. **Run the agent so its session is addressable.** The working station keeps sandcastle `run()` for its first turn and reads `session_id` from the stream's `result` line (`total_cost_usd` is already read there; spike, `2026-12-04-…:223`).
2. **Before the job ends** (after the last turn, before `close()`), in order:
   - If the context exceeds a threshold, run `claude -p --resume <id> "/compact <focus on decisions, open question, branch state>"` while the cache is still warm.
   - `exec('gzip -c "$HOME/.claude/projects/<enc>/<id>.jsonl" | base64 -w0')`.
   - On the host: decode, cap the size (for example 8 MB compressed, under Linear Free's 10 MB), and check that every line is JSON with `sessionId == <id>`.
   - Redact every secret value with `redactor()`, then AES-256-GCM it under the HKDF key with the AAD from section 4.
   - Upload with Linear `fileUpload`, and record the asset URL, sequence and hash where only Hopper writes.
   - Nothing reaches the log; failures throw a fixed-text `SafeError`.
3. **Next job, on an owner reply:**
   - Fetch the pointer and download with the app token.
   - Decrypt. Any failure falls back to A.
   - Install the recorded Claude Code version if it differs from the latest (`npm i -g @anthropic-ai/claude-code@<v>`). If that fails, try the latest.
   - Create the sandbox. **After** `onSandboxReady`, write the file with `exec('mkdir -p … && base64 -d | gunzip > …', { stdin })`, not `copyFileIn`.
4. **Resume:** `sandbox.exec('claude --print --verbose --output-format stream-json --model <m> --resume <id>', { stdin: prompt, onLine: progress.live })`. The flags mirror sandcastle's command (`chunk-HR6542OL.js:1212-1226`). Pass the prompt through stdin, as sandcastle does, so ticket text never reaches argv. The prompt:
   - restates the owner's reply **as fetched from Linear**, so the authoritative turn comes from the host, not from history;
   - says the branch may have moved;
   - asks for the same typed `result` block.

   Parse it with the existing `extractResult`.
5. **Fall back to A** when any of these happens: no pointer, decryption fails, the version can't be installed, a non-zero exit, `No conversation found`, an `is_error` result, or an unparseable result. Fallback is silent in the log (fixed step name) and gets one `thought` in the session. A's ledger is written on every job anyway.
6. **Clean up:** drop the stored transcript when the ticket reaches Done or Canceled, or after N days **[I]**.

The code change, roughly: `Box` gains `exec` options (`stdin`, `onLine`; `src/sandbox.ts:21-25`); a `session-store.ts` handles extraction, the envelope and the Linear upload; and a resume path sits next to `box.run`.

## 8. New attack surface, against the invariants

| Invariant (`CLAUDE.md:25-34`) | What B adds | Holds if |
|---|---|---|
| Logs carry fixed text | A new step that handles ticket-derived bytes | Only fixed step names are logged. Errors are `SafeError` with fixed text. Content never reaches `console` |
| Diagnostics go to the session, redacted | The transcript is a new store of agent output | It is redacted with the same `redactor`, and stored only encrypted, in a place as private as the session |
| Secrets via `secrets.ts`, out of the sandbox | A key derived from `LINEAR_CLIENT_SECRET` | Derived on the host only. Never passed to `exec` env or argv |
| The sandbox gets the repo and the Claude token only; `captureSessions: false` | A file now crosses the sandbox boundary twice | Out via `exec` stdout, in via `exec` stdin, both inside the namespace. Never `copyFileOut`/`copyFileIn` or `resumeSession`. Only the `.jsonl` is restored: no settings, hooks or plugins (the reset's `CLEAR_CONFIG` list, `src/sandbox.ts:37-39`, still applies) |
| Prompts inline, never `promptFile` | The resume prompt | Sent on stdin |
| Child processes use argv arrays | One shell string for resume | Built from fixed text plus a validated UUID and a validated model id, with `sh()` quoting |
| Untrusted ticket text | The transcript is agent-writable and tampering works **[M]** | It is treated as untrusted input to an agent with write tools: same class as the ticket, no escalation. The store is AEAD-protected against outsiders, and the owner's reply is re-sent from Linear |
| Persona-neutral `src/` | — | Unaffected |

Net new risks: a key-management mistake (for example, logging the key or a nonce reuse bug), a growing amount of sensitive code and text kept in Linear storage, and a dependence on an internal file format that the A fallback absorbs.

## 9. A and B side by side

| | A: restart from a record | B: resume the conversation (with fallback to A) |
|---|---|---|
| Speed to first token after the job starts | Prompt only; then the agent re-reads files (minutes of tool turns) **[I]** | A ~2 s CLI start (2.17 s wall for a trivial path resume **[M]**) plus prefill of the whole context; pinning a version adds an npm install **[U]** |
| Token cost per late reply | ~$0.5–0.8 to re-orient on modest code **[I]** | Within 1 h on the same version: cents. Cold: 2× write of the full context, ~$1.20 at 150k **[I]**. Compacting at job end bounds it |
| Quality | Fresh state; loses tacit context; only as good as the ledger | Full memory of attempts and reasons; risks stale views and noise |
| Security | No new store; inputs are Hopper-written or Linear text | New encrypted store, key derivation, extraction and insertion paths. Safe only as designed in sections 3, 4 and 7 |
| Setup per factory | None | None with Linear storage; `actions: read` with artifacts; a KV binding with the worker |
| Fragility | Low; depends on Hopper's own prompts | Depends on the internal transcript format (Anthropic warns it changes), on CLI resume behaviour and on Linear upload limits. Each failure falls back to A |
| Code | Ledger writing plus a prompt | All of A, plus about 200–300 lines and tests **[I]** |

## 10. Recommendation

**Hybrid: B with automatic fallback to A, built in that order.**

1. Build A first. The ledger comment and a prompt that reads the ticket, ledger and thread are needed anyway: as B's fallback, for replies after the stored transcript expires or is unreadable, and for any human reading the ticket.
2. Then add B behind the fallback, with Linear as the store, AES-GCM under an HKDF key from `LINEAR_CLIENT_SECRET`, `exec`-only transfer, version pinning, and compaction before parking.
3. Keep the 15-minute linger. Within it, a reply resumes in place in seconds with no transfer at all. B covers the gap from 15 minutes to days.

This gives Hopper Cyrus-like continuity ("it remembers what it tried") with no always-on machine. The added trust surface is one encrypted file whose trust level equals the ticket's. If spike 1 shows that real Hopper contexts are large and B's answers are no better than A's, stop at A. Nothing in A is wasted.

## 11. What still needs a live spike, in the order it decides things

1. **Value:** on two or three real tickets, record context tokens at job end. Then answer the same follow-up both ways and compare: B (cold, after more than 1 h) against A (ledger restart), on cost (`total_cost_usd`), time to a correct answer, and quality as judged by the owner. This decides whether B is worth building.
2. **Round trip on Actions inside bwrap:**
   - extract via `exec` + base64;
   - a new job on a new runner writes via `exec` stdin and resumes with `--resume <id>` through `sandbox.exec`, with stream-json lines reaching `progress.live`;
   - confirm the worktree path is identical across jobs;
   - non-ASCII content survives;
   - measure the cache hit when the reply comes within 1 h on the same version.
3. **Linear as the store:**
   - the app token (`actor=app`) can `fileUpload` and download;
   - the upload limit on the Free plan;
   - whether an **unreferenced** upload persists, and if not, the least visible place to reference it (agent activity, attachment metadata).
4. **Version policy:** the time and reliability of installing the recorded Claude Code version, compared with resuming on the latest, over a longer span than two months.
5. **Compaction at park:** the cost of `/compact` while warm, and whether a compacted resume answers as well as a full one.
6. **Failure paths:** a corrupted, oversized, wrong-key or wrong-ticket envelope, and a missing version, each landing in A with one fixed log line and one `thought`.

## Appendix: probe log (2026-12-05, macOS, Claude Code 2.1.337 unless stated)

Run in `/private/tmp/claude-501/s/303351078823/scratchpad/probe`, with `--setting-sources project --strict-mcp-config` so the owner's hooks and MCP servers stayed out, on Haiku. The probe dirs it created under `~/.claude/projects` and `~/.claude/session-env` were deleted afterwards. A fresh `CLAUDE_CONFIG_DIR` was not usable, since it returned `"Not logged in · Please run /login"`.

1. `FAKE_SECRET=sk-fake-PROBE-7731 claude -p … "Remember the codeword PEREGRINE-42…"` → session `3d281389-…`; `cache_creation: {ephemeral_1h_input_tokens: 8364, ephemeral_5m_input_tokens: 0}`.
2. `claude -p … --allowedTools "Bash(printenv *)" --resume 3d281389-… "run printenv FAKE_SECRET"` → `'sk-fake-PROBE-7731'`; cache read 41,324; `grep -c sk-fake-PROBE-7731 <jsonl>` → 2 lines (tool result, reply). Transcript 203 KB, 75 lines.
3. The transcript was copied to `elsewhere/s1.jsonl` and its project dir deleted. From `cwdB`: `claude -p … --resume $P/elsewhere/s1.jsonl "What was the codeword?"` → `'PEREGRINE-42'`, 2.17 s wall, cache read 20,921. Afterwards `elsewhere/` held `s1.jsonl` (plus one appended `cost-state` line) and a new `3d281389-….jsonl` whose new turns had `cwd` = `cwdB`.
4. Tamper: `PEREGRINE-42` → `OSPREY-99` in the one `user` line only, then a resume from `cwdC` → `'OSPREY-99\n\nMy earlier reply said PEREGRINE-42, which was wrong. The codeword you gave was OSPREY-99.'`
5. Versions: 2.1.333 → 2.1.337 `'HERON-7'` (cache read 15,445); 2.1.337 → 2.1.333 `'PEREGRINE-42'` (21,063); 2.1.290 → 2.1.337 `'EGRET-3'` (cache read 0, 1 h write 30,258); 2.1.337 → 2.1.290 `'PEREGRINE-42'`. 2.1.290 was installed with `npm i @anthropic-ai/claude-code@2.1.290` in a scratch dir.
6. Transcript only: `session-env/<id>`, `file-history/<id>` and the project dir were deleted, then a resume by path from `cwdE` → `'HERON-7'`.
7. cwd: a resume from `cwdF` with `--tools ""`, asking for the working directory in its environment info → `cwdF`, the new one.
8. Compaction: `claude -p … --resume <copy> "/compact keep the codeword"` → empty result, `is_error: false`; the next resume → `'PEREGRINE-42'`; the file holds 2 `compact_boundary` / `isCompactSummary` markers.
9. Size: `gzip -9` 207,880 → 56,626 B; `zstd -19` → 30,763 B.
