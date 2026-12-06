# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm test                                                                      # all tests
node --import tsx --test test/lines/ship-ticket.test.ts                       # one file
node --import tsx --test --test-name-pattern "stop" test/lines/ship-ticket.test.ts   # one test
npm run typecheck
npm run e2e -- --ref <branch>                                                 # real tickets on a test repo, on demand only: docs/setup.md
npx wrangler deploy --dry-run                                                 # worker still bundles
actionlint                                                                    # complains only about job.workflow_repository / job.workflow_sha and concurrency's queue key, which work
```

There is no build step and no linter. TypeScript runs directly through tsx, so local imports carry the `.ts` extension.

`src/main.ts` and `src/cleanup.ts` run on import and need a GitHub runner, so tests cover `src/foreman.ts`, `src/lines/`, and `src/stations/` with injected dependencies instead. Merging to `main` is a release: target repos call the reusable workflow (`.github/workflows/run.yml`) at `@main`. The worker is separate and changes only on `npx wrangler deploy`.

## Invariants

The target repo can be public and ticket text is untrusted. These hold the trust model together:

- **Logs** carry fixed step names and error class names. Throw `SafeError` for a message that may be logged: fixed text or an HTTP status, with nothing from a ticket, agent, token or response body. Sandcastle's output stays muted because it prints the branch name, which contains the ticket title.
- **Diagnostics** (what an agent did, why its result was unusable) go to the run's Linear session through `src/diagnostics.ts`, redacted with the values from `src/secrets.ts` on the host, and never to the Actions log.
- **Secrets** enter through `src/secrets.ts`, the first import of both entries. It removes them from `process.env`, because sandcastle forwards env keys that a target's `.sandcastle/.env` names.
- **The sandbox** receives the repo and `CLAUDE_CODE_OAUTH_TOKEN`. It also receives copies of the files a prompt links on `uploads.linear.app` (`src/attachments.ts`): the host fetches them with the Linear token, which goes to that host only, and writes them to the sandbox's private `/tmp`. Install commands belong in `sandbox.onSandboxReady` (a host hook would run the target's scripts beside the secrets). `captureSessions: false` and no output retries close a path that copied files out of the sandbox through symlinks. A ticket's working session is kept between jobs (`src/saved-session.ts`): its transcript is read out with commands run inside the sandbox, never a host file copy, and is stored in the target repo only sealed, under a key derived from the Linear client secret.
- **Prompts** are Markdown in `prompts/`, filled in by `src/prompt.ts` and passed inline. Sandcastle's `promptFile` executes `` !`command` `` text, which a ticket could contain.
- **Child processes** use `execFile` with argument arrays and a minimal env; git runs with `core.hooksPath=/dev/null`; tokens travel in env, outside argv and URLs. In workflows, `${{ }}` values reach scripts through step `env`.
- **Worker code** uses web standards only: anything `worker.ts` imports stays free of `node:` modules.
- **Agent-session calls** to Linear (a developer preview API) live in `src/agent-session.ts`.
- **`LINEAR_SCOPES`** is one constant: requesting a different scope set revokes the app's existing tokens.
- **Anyone can run their own factory**, so `src/` stays persona-neutral and holds no personal ids, repo names, or hardcoded bot/Foreman names.

## Where to look

- Domain vocabulary (`Factory`, `Foreman` / `Hopper`, `Order`, `Line`, `Station`, `Run`, `Session`, `Gate`): `GLOSSARY.md`. Read before naming modules, types, prompts, or user-facing docs.
- Execution flow, module boundaries (`worker`, `foreman`, `lines`, `stations`), `run.yml` jobs, locks, `run-state.json`, and wave seams: `ARCHITECTURE.md`. Read before changing how runs route, lock, merge, or recover.
- Design contracts and historical decisions: `docs/superpowers/specs/2026-12-03-factory-architecture-design.md`, `docs/superpowers/specs/2026-12-01-linear-implement-design.md`, and `docs/superpowers/specs/2026-12-02-spec-implement-design.md`.
- What is proven on real services, untested, or a known issue: `docs/verify-first.md`.
- Fixed text a person reads in Linear: `src/voice.ts`, checked by `test/voice.test.ts`. The persona the prompts carry: `prompts/persona.md`.
- Linear (`Hopper`), GitHub App, worker, and target-repo setup: `docs/setup.md`. Update it with any change a person setting up would notice.

## Agent skills

### Issue tracker

Linear, workspace Baz Studio, team BAZ, project Factory. See `docs/agents/issue-tracker.md`.
