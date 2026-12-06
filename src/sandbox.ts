// The job's sandbox: created once, on the first station's branch, so the target repo is installed once.
// Every station of the job runs in it, one after another; main.ts closes it when the job ends.
// Its worktree keeps a branch checked out until then, and the host cannot `git branch -f` or add a worktree
// for that branch meanwhile. Today's Lines never prepare a branch a station of the same job already ran on.
import type { z } from "zod";
import type { AgentInput } from "./foreman.ts";
import { sh } from "./prompt.ts";
import { extractResult, resultEvidence } from "./result.ts";
import { resultSchema } from "./outcome.ts";
import { PROJECT_DIR } from "./saved-session.ts";
import { SafeError } from "./safe-error.ts";
import { IMPLEMENT_MODEL, IMPLEMENT_TIMEOUT_MS } from "./stations/implement.ts";
import { MERGE_MODEL, MERGE_TIMEOUT_MS, mergeSchema } from "./stations/merge.ts";
import { PLAN_MODEL, PLAN_TIMEOUT_MS, planSchema } from "./stations/plan.ts";
import { PR_MODEL, PR_TIMEOUT_MS, prTextSchema } from "./stations/pr.ts";
import { REVIEW_MODEL, REVIEW_TIMEOUT_MS, reviewSchema } from "./stations/review.ts";
import { TRIAGE_MODEL, TRIAGE_TIMEOUT_MS, triageSchema } from "./stations/triage.ts";
import { WORK_STATION } from "./stations/work.ts";

export type Station<T> = { name: string; model: string; schema: z.ZodType<T>; timeoutMs: number };

// What the job's sandbox needs from sandcastle's Sandbox; main.ts binds the model, logging and mute.
// The session id is Claude's own, read from its output: null when the output carried none.
export type Box = {
  run(o: { model: string; prompt: string; idleTimeoutSeconds: number; signal: AbortSignal }): Promise<{ stdout: string; sessionId: string | null }>;
  // Continues a session this sandbox ran, in place: its transcript lives in the sandbox's home.
  resume(o: { model: string; sessionId: string; prompt: string; idleTimeoutSeconds: number; signal: AbortSignal }): Promise<{ stdout: string; sessionId: string | null }>;
  exec(command: string, stdin?: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  close(): Promise<{ preservedWorktreePath?: string }>;
};

// A session's transcript, as Claude keeps it under ~/.claude/projects/<dir>/<session id>.jsonl.
export type Transcript = { dir: string; transcript: string };

export type JobSandbox = {
  run<T>(station: Station<T>, a: AgentInput): Promise<T>;
  // A station whose Claude session can be resumed later: with `resume`, it continues that session. With `restore`,
  // the session comes from an earlier job: its transcript is written into this sandbox first.
  session<T>(station: Station<T>, a: AgentInput & { resume?: string; restore?: Transcript }): Promise<{ result: T; sessionId: string | null }>;
  // The transcript of a session this sandbox ran, for a later job; null when there is none to read.
  exportSession(sessionId: string): Promise<Transcript | null>;
  // Never throws: a failed close is logged and leaves the job's result as it was.
  close(): Promise<void>;
};

const GIT = "git -c core.hooksPath=/dev/null";
// A project directory under the sandbox's ~/.claude/projects, checked against PROJECT_DIR by the caller.
const projectDir = (dir: string) => `"$HOME/.claude/projects/"${sh(dir)}`;
// A resumed id reaches a shell command in main.ts.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Agent config an earlier station could have written, so it cannot reach the next one: the home's settings,
// hooks, commands, agents, plugins, skills and MCP servers. Never ~/.claude/projects: a resume reads its transcript
// there. In the repo, the reset restores tracked config and the last clean removes ignored files under the agent's
// config paths, which a fresh worktree never holds.
const CLEAR_CONFIG = [
  `rm -rf "$HOME"/.claude/settings*.json "$HOME"/.claude/hooks "$HOME"/.claude/commands "$HOME"/.claude/agents "$HOME"/.claude/plugins "$HOME"/.claude/skills "$HOME"/.claude.json`,
];
// Without -x, so the installed (ignored) node_modules survives.
const resetTo = (branch: string) =>
  [...CLEAR_CONFIG, `${GIT} reset -q --hard`, `${GIT} clean -fdq`, `${GIT} clean -fdqX -- .claude .mcp.json CLAUDE.local.md`,
    `${GIT} checkout -q ${sh(branch)} --`].join(" && ");

export function createJobSandbox(o: {
  open(branch: string): Promise<Box>;
  now(): number;
  log(step: string, err?: unknown): void;
  // A station's unusable result, for the Linear session: never the error, which is logged. Never throws.
  evidence?(station: string, e: ReturnType<typeof resultEvidence>): Promise<void>;
  // Copies the files the prompt links into the sandbox and returns the prompt to send. Never throws.
  attach?(box: Box, prompt: string): Promise<string>;
}): JobSandbox {
  let opened: Promise<Box> | undefined;
  let closed = false;

  // Fixed step names only: the time saved shows in the public log, nothing from the ticket does.
  const timed = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
    const start = o.now();
    try { return await fn(); } finally { o.log(`${step} took ${((o.now() - start) / 1000).toFixed(1)}s`); }
  };

  // Each later station starts from a clean tree on its own branch, with no config the last one left.
  async function switchTo(box: Box, branch: string) {
    if ((await box.exec(resetTo(branch))).exitCode !== 0) throw new SafeError("the sandbox could not be reset between stations");
    const status = await box.exec(`${GIT} status --porcelain`);
    if (status.exitCode !== 0 || status.stdout.trim() !== "") throw new SafeError("the sandbox worktree is not clean after the reset");
    const head = await box.exec(`${GIT} rev-parse --abbrev-ref HEAD`);
    if (head.exitCode !== 0 || head.stdout.trim() !== branch) throw new SafeError("the sandbox is not on the station's branch");
  }

  async function go<T>(station: Station<T>, { branch, prompt, signal, resume, restore }: AgentInput & { resume?: string; restore?: Transcript }) {
    signal.throwIfAborted();
    if (closed) throw new SafeError("the sandbox is closed");
    let box: Box;
    if (!opened) {
      // A failed create (the install) stays failed: no station retries on a fresh sandbox.
      opened = timed("creating the sandbox", () => o.open(branch));
      box = await opened;
    } else {
      box = await opened;
      await timed("switching stations", () => switchTo(box, branch));
    }
    if (restore) {
      const r = await box.exec(`mkdir -p ${projectDir(restore.dir)} && cat > ${projectDir(restore.dir)}/${sh(`${resume}.jsonl`)}`, restore.transcript);
      if (r.exitCode !== 0) throw new SafeError("the saved session could not be restored");
    }
    if (o.attach) prompt = await o.attach(box, prompt);
    const agent = { model: station.model, prompt, idleTimeoutSeconds: station.timeoutMs / 1000, signal };
    const { stdout, sessionId } = await timed(station.name, () =>
      resume === undefined ? box.run(agent) : box.resume({ ...agent, sessionId: resume }));
    try {
      return { result: extractResult(stdout, "result", station.schema), sessionId };
    } catch (err) {
      await o.evidence?.(station.name, resultEvidence(stdout, "result"));
      throw err;
    }
  }

  return {
    run: async (station, { branch, prompt, signal }) => (await go(station, { branch, prompt, signal })).result,
    async session(station, a) {
      if (a.resume !== undefined && !SESSION_ID.test(a.resume)) throw new SafeError("Unsafe session id");
      if (a.restore && (a.resume === undefined || !PROJECT_DIR.test(a.restore.dir) || /^\.+$/.test(a.restore.dir))) {
        throw new SafeError("Unsafe project directory");
      }
      return go(station, a);
    },
    // Read inside the sandbox, so a symlink can only point at what the sandbox already sees, and find skips one anyway.
    async exportSession(sessionId) {
      if (!SESSION_ID.test(sessionId)) throw new SafeError("Unsafe session id");
      if (closed || !opened) return null;
      let box: Box;
      try { box = await opened; } catch { return null; }
      const found = await box.exec(`find "$HOME/.claude/projects" -mindepth 2 -maxdepth 2 -type f -name ${sh(`${sessionId}.jsonl`)}`);
      const dir = found.exitCode === 0 ? found.stdout.split("\n")[0].trim().split("/").at(-2) : undefined;
      if (!dir || !PROJECT_DIR.test(dir) || /^\.+$/.test(dir)) return null;
      const read = await box.exec(`cat -- ${projectDir(dir)}/${sh(`${sessionId}.jsonl`)}`);
      return read.exitCode === 0 && read.stdout !== "" ? { dir, transcript: read.stdout } : null;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (!opened) return;
      let box: Box;
      try { box = await opened; } catch { return; } // sandcastle already tore down a failed create.
      try {
        const r = await timed("closing the sandbox", () => box.close());
        // The path holds the branch name, which holds the ticket title.
        if (r.preservedWorktreePath !== undefined) o.log("closing the sandbox: the worktree had uncommitted changes and was kept");
      } catch (err) {
        o.log("closing the sandbox", err);
      }
    },
  };
}

// The station functions a Line takes, bound to the job's one sandbox. Each keeps its own model, schema and time limit.
export const stationsIn = (sandbox: Pick<JobSandbox, "run" | "session">) => {
  const bind = <T>(station: Station<T>) => (a: AgentInput) => sandbox.run(station, a);
  return {
    runTriage: bind({ name: "triage", model: TRIAGE_MODEL, schema: triageSchema, timeoutMs: TRIAGE_TIMEOUT_MS }),
    runImplement: bind({ name: "implement", model: IMPLEMENT_MODEL, schema: resultSchema, timeoutMs: IMPLEMENT_TIMEOUT_MS }),
    runPlan: bind({ name: "plan", model: PLAN_MODEL, schema: planSchema, timeoutMs: PLAN_TIMEOUT_MS }),
    runMerge: bind({ name: "merge", model: MERGE_MODEL, schema: mergeSchema, timeoutMs: MERGE_TIMEOUT_MS }),
    runReview: bind({ name: "review", model: REVIEW_MODEL, schema: reviewSchema, timeoutMs: REVIEW_TIMEOUT_MS }),
    runPr: bind({ name: "pr", model: PR_MODEL, schema: prTextSchema, timeoutMs: PR_TIMEOUT_MS }),
    runWork: (a: AgentInput & { resume?: string; restore?: Transcript }) => sandbox.session(WORK_STATION, a),
  };
};

// Runs one job with its sandbox and closes it however the job ends: done, failed, stopped or timed out.
export async function withSandbox<T>(sandbox: Pick<JobSandbox, "close">, job: () => Promise<T>): Promise<T> {
  try { return await job(); } finally { await sandbox.close(); }
}
