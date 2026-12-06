import { secrets } from "./secrets.ts"; // first
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeCode, createSandbox, type Sandbox } from "@ai-hero/sandcastle";
import { bwrap } from "@ai-hero/sandcastle/sandboxes/bwrap";
import { z } from "zod";
import { postActivity } from "./agent-session.ts";
import { createAttachments } from "./attachments.ts";
import { createDiagnostics, redactor } from "./diagnostics.ts";
import { bindLinear, payloadSchema, startOrder, type ForemanDeps } from "./foreman.ts";
import { botIdentity, createGh, createGit, createPr } from "./git.ts";
import { createGitHubApp } from "./github-app.ts";
import { createLinear } from "./linear.ts";
import { lingerMinutes } from "./lines/linger.ts";
import { buildTicket } from "./lines/ship-spec/build.ts";
import { mergeWave, readOutcomes } from "./lines/ship-spec/merge.ts";
import { muted, quietOnShutdown } from "./mute.ts";
import { createProgress } from "./progress.ts";
import { setupCommand, sh } from "./prompt.ts";
import { describeError, SafeError } from "./safe-error.ts";
import { createSessionStore } from "./saved-session.ts";
import { createJobSandbox, stationsIn, withSandbox, type Box } from "./sandbox.ts";
import { assistantText, sessionIdOf } from "./stream.ts";

// Step names and error classes only: this log is public on public repositories.
const log = (step: string, err?: unknown) =>
  err === undefined ? console.log(step) : console.error(`${step} failed: ${describeError(err)}`);

function fail(err: unknown): never {
  log("factory", err);
  process.exit(1);
}
// Node would print the whole error.
process.on("uncaughtException", fail);

const text = z.string().min(1);
// Ids only: these come from the start job's outputs.
const waveEntry = z.object({ issueId: z.uuid(), identifier: text, notesCommentId: z.uuid().nullable() });
const json = <T>(schema: z.ZodType<T>) => text.transform((s) => JSON.parse(s)).pipe(schema);

// Renamed into place, so a cancelled job never leaves half a file for the next reader.
function writeJson(path: string, value: unknown) {
  writeFileSync(`${path}.new`, JSON.stringify(value));
  renameSync(`${path}.new`, path);
}

async function main() {
  const { linearClientId, linearClientSecret, claudeToken, ghToken, appId, appKey } = z.object({
    linearClientId: text, linearClientSecret: text, claudeToken: text, ghToken: text,
    // GitHub exports an unset secret as ""; a pasted App ID can carry spaces.
    appId: z.string().trim().optional(), appKey: z.string().optional(),
  }).parse(secrets);
  const env = z.object({
    PAYLOAD: text, TARGET_DIR: text, DEFAULT_BRANCH: text, RUNNER_TEMP: text,
    GITHUB_REPOSITORY: text, GITHUB_SERVER_URL: text, GITHUB_RUN_ID: text,
    FACTORY_ROLE: z.enum(["start", "build", "merge"]).default("start"),
  }).parse(process.env);
  const payload = payloadSchema.parse(JSON.parse(env.PAYLOAD));
  const builder = env.FACTORY_ROLE === "build" ? z.object({ TICKET: json(waveEntry) }).parse(process.env).TICKET : undefined;

  const config = {
    targetDir: env.TARGET_DIR, tempDir: env.RUNNER_TEMP, repo: env.GITHUB_REPOSITORY,
    serverUrl: env.GITHUB_SERVER_URL, defaultBranch: env.DEFAULT_BRANCH, token: ghToken,
  };
  const gh = createGh(config);
  const statePath = join(env.RUNNER_TEMP, "run-state.json");

  // Opt-in: with both secrets the App opens the PR, so it can trigger the target's own workflows.
  const useApp = Boolean(appId && appKey);
  if (Boolean(appId) !== Boolean(appKey)) log("App secrets: only one of FACTORY_APP_ID and FACTORY_APP_PRIVATE_KEY is set");
  // Async, so a PKCS#1 key throws as a rejection the callers below already handle.
  const app = async () => createGitHubApp(appId!, appKey!);
  if (useApp) {
    try {
      const slug = await (await app()).appSlug();
      const id = Number(gh([`users/${slug}[bot]`, "--jq", ".id"]));
      if (!Number.isInteger(id) || id <= 0) throw new SafeError("GitHub App bot user id is not a positive integer");
      const { name, email } = botIdentity(slug, id);
      const opts = { stdio: "pipe", env: { PATH: process.env.PATH, HOME: process.env.HOME } } as const;
      execFileSync("git", ["config", "--global", "user.name", name], opts);
      execFileSync("git", ["config", "--global", "user.email", email], opts);
    } catch (err) {
      log("setting the App's git identity", err);
    }
  }

  const gql = createLinear({ clientId: linearClientId, clientSecret: linearClientSecret });
  // What the agents do, and why a result was unusable, go to the session, never to this log.
  // A spec's builders share its session, so each names its ticket.
  const where = builder ? `${builder.identifier}: ` : "";
  const redact = redactor(Object.values(secrets));
  const linear = bindLinear(gql);
  const diagnostics = createDiagnostics({
    postThought: (body) => postActivity(gql, payload.sessionId, { type: "thought", body: `${where}${body}` }),
    redact,
    log,
  });
  // The checklist, the live line, milestones and check-ins. Only the session sees them.
  const progress = createProgress({
    linear, sessionId: payload.sessionId, redact, now: Date.now, log, prefix: where,
    after(ms, fn) {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  });

  // The job's one sandbox, created by the first station that runs an agent. Sandcastle's output stays muted:
  // it prints the branch name. Install commands run in the sandbox with the token unset.
  const setup = setupCommand(readdirSync(env.TARGET_DIR));
  const openSandbox = async (branch: string): Promise<Box> => {
    const unguard = quietOnShutdown();
    let sandbox: Sandbox;
    try {
      sandbox = await muted(() => createSandbox({
        cwd: env.TARGET_DIR,
        branch,
        sandbox: bwrap({ env: { CLAUDE_CODE_OAUTH_TOKEN: claudeToken } }),
        hooks: setup ? { sandbox: { onSandboxReady: [{ command: setup, timeoutMs: 900_000 }] } } : undefined,
      }));
    } catch (err) { unguard(); throw err; }
    return {
      // Inline prompts only: sandcastle runs !`commands` in a promptFile, and ticket text is untrusted.
      run: async ({ model, prompt, idleTimeoutSeconds, signal }) => {
        let sessionId: string | null = null;
        try {
          const { stdout } = await muted(() => sandbox.run({
            // Capture follows symlinks out of the sandbox, so a hostile agent could read host files.
            agent: claudeCode(model, { captureSessions: false }),
            prompt,
            logging: {
              type: "file", path: join(env.RUNNER_TEMP, "agent.log"),
              onAgentStreamEvent: (e) => {
                if (e.type !== "raw") return;
                progress.live(e.line);
                sessionId = sessionIdOf(e.line) ?? sessionId;
              },
            },
            idleTimeoutSeconds,
            signal,
          }));
          return { stdout, sessionId };
        } finally {
          await diagnostics.settle(); // outside muted(), so a failed post is logged
        }
      },
      // Sandcastle resumes only a session it captured to the host, which captureSessions: false rules out, so the
      // flags are copied from its own claude command. The prompt goes on stdin; the token is in the sandbox's env,
      // as for run(). Each exec is its own PID namespace, so a stop file, not a second exec's pkill, ends it.
      resume: async ({ model, sessionId, prompt, idleTimeoutSeconds, signal }) => {
        signal.throwIfAborted();
        // Its own name per call: a stale file, or one touched before the command starts, cannot end another resume.
        const stop = sh(`/tmp/hopper-stop-${randomUUID()}`);
        const claude = `timeout ${idleTimeoutSeconds} claude --print --verbose --dangerously-skip-permissions --output-format stream-json`
          + ` --model ${sh(model)} --resume ${sh(sessionId)}`;
        // ponytail: kill by command line; a process-group kill if pkill proves unreliable
        const watch = `(while [ ! -e ${stop} ]; do sleep 1; done; pkill -f -- ${sh(`--resume ${sessionId}`)}) &`;
        const lines: string[] = [];
        let id: string | null = null;
        try {
          const r = await muted(() => {
            const onAbort = () => { void sandbox.exec(`touch ${stop}`).catch(() => {}); };
            signal.addEventListener("abort", onAbort, { once: true });
            return sandbox.exec(`${watch} ${claude}; s=$?; kill $! 2>/dev/null; rm -f ${stop}; exit $s`, {
              stdin: prompt,
              onLine: (line) => { lines.push(line); progress.live(line); id = sessionIdOf(line) ?? id; },
            }).finally(() => signal.removeEventListener("abort", onAbort));
          });
          signal.throwIfAborted();
          if (r.exitCode !== 0) throw new SafeError(`the resumed session exited with code ${r.exitCode}`);
          return { stdout: assistantText(lines), sessionId: id };
        } finally {
          await diagnostics.settle(); // outside muted(), so a failed post is logged
        }
      },
      exec: (command, stdin) => muted(() => sandbox.exec(command, stdin === undefined ? undefined : { stdin })),
      close: async () => { try { return await muted(() => sandbox.close()); } finally { unguard(); } },
    };
  };
  // Linear's upload links answer 401 without the app's token, so the host copies the files in; the token stays here.
  const attach = createAttachments({ upload: gql.upload, log });
  const jobSandbox = createJobSandbox({ open: openSandbox, now: Date.now, log, evidence: diagnostics.evidence, attach });
  // A ticket's working session, kept sealed in the target repo between jobs. The key comes from the Linear client
  // secret, which only this host holds; the transcript is read out of the sandbox before it closes.
  const store = createSessionStore({
    tempDir: env.RUNNER_TEMP, repo: env.GITHUB_REPOSITORY, serverUrl: env.GITHUB_SERVER_URL, token: ghToken, secret: linearClientSecret,
  });
  const sessions = {
    load: store.load,
    async save(issueId: string, s: { sessionId: string; branch: string; readUntil: string }) {
      const t = await jobSandbox.exportSession(s.sessionId);
      if (t) await store.save(issueId, { ...s, ...t });
    },
  };

  const deps: ForemanDeps = {
    linear,
    progress,
    git: createGit(config, gh),
    pr: createPr(config, gh),
    ...stationsIn(jobSandbox),
    state: { write: (s) => writeJson(statePath, s) },
    repo: env.GITHUB_REPOSITORY,
    runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    now: Date.now,
    every(ms, fn) {
      const timer = setInterval(fn, ms);
      return () => clearInterval(timer);
    },
    log,
    appToken: useApp ? async () => {
      const t = await (await app()).installationToken(env.GITHUB_REPOSITORY, { contents: "write", pull_requests: "write" });
      if (!t) throw new SafeError("GitHub App is not installed on this repository");
      return t;
    } : undefined,
    defaultBranch: env.DEFAULT_BRANCH,
    redact,
    lingerMs: lingerMinutes(process.env.FACTORY_LINGER_MINUTES) * 60_000,
    sessions,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };

  // Every role closes its sandbox, if a station made one, however the job ends.
  return withSandbox(jobSandbox, () => runRole(env.FACTORY_ROLE));

  async function runRole(role: typeof env.FACTORY_ROLE) {
    switch (role) {
      case "start": {
        const { GITHUB_OUTPUT } = z.object({ GITHUB_OUTPUT: text }).parse(process.env);
        const r = await startOrder(payload, deps);
        // Ids only: job outputs can show in the public log.
        appendFileSync(GITHUB_OUTPUT, r.mode === "wave"
          ? `mode=wave\nwave=${JSON.stringify(r.wave)}\nspec=${JSON.stringify(r.spec)}\n`
          : `mode=${r.mode}\n`);
        return r.mode === "wave" ? r.mode : r.result;
      }
      case "build": {
        const outcomePath = join(env.RUNNER_TEMP, `outcome-${builder!.issueId}.json`);
        const r = await buildTicket(payload, builder!, { ...deps, outcome: { write: (o) => writeJson(outcomePath, o) } });
        // Exit 1 runs the job's cleanup step, which retries a failed restore.
        return r.restoreFailed ? "failed" : r.kind;
      }
      case "merge": {
        const { WAVE, SPEC, OUTCOMES_DIR } = z.object({
          WAVE: json(z.array(waveEntry)), SPEC: json(payloadSchema.shape.spec.unwrap()), OUTCOMES_DIR: text,
        }).parse(process.env);
        return mergeWave(payload, WAVE, SPEC, readOutcomes(OUTCOMES_DIR), deps, process.env.RUN_CANCELLED === "true");
      }
    }
  }
}

main().then((result) => {
  log(`Result: ${result}`);
  process.exit(result === "failed" ? 1 : 0);
}, fail);
