// What a run shows in its Linear session while it works: the checklist, one live line, milestones and
// check-ins. Every post is best-effort: a failure is logged by step name and never reaches the run.
// Nothing here goes to the Actions log, which can be public.
import type { PlanStatus, PlanStep } from "./agent-session.ts";
import type { Linear } from "./foreman.ts";
import type { Check } from "./outcome.ts";
import { cut } from "./ledger.ts";
import { HEADLINE, HEADLINE_MAX, LIVE, RAN, STEP_MAX, stillWorking } from "./voice.ts";

export const LIVE_EVERY_MS = 20_000;
// Linear marks a session stale 30 minutes after its last activity.
export const CHECK_IN_AFTER_MS = 20 * 60_000;
export const PARAMETER_MAX = 200;
const SUMMARY_MAX = 255;

const WRITES = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const TODO_STATUS: Record<string, PlanStatus> = { pending: "pending", in_progress: "inProgress", completed: "completed" };

const str = (v: unknown) => (typeof v === "string" ? v : "");

// The latest tool call in one line of Claude Code's stream-json output, a subagent's own calls included.
export function toolUse(line: string): { name: string; input: Record<string, unknown> } | null {
  if (!line.startsWith("{")) return null;
  let content: unknown;
  try {
    const obj = JSON.parse(line);
    if (obj?.type !== "assistant") return null;
    content = obj.message?.content;
  } catch { return null; }
  if (!Array.isArray(content)) return null;
  const use = content.findLast((b) => b?.type === "tool_use" && typeof b.name === "string");
  if (!use) return null;
  return { name: use.name, input: use.input && typeof use.input === "object" ? use.input : {} };
}

// A fixed phrase per tool, and the path, command or query it was given.
export function describe(name: string, input: Record<string, unknown>): { action: string; parameter: string } {
  switch (name) {
    case "Read": return { action: LIVE.read, parameter: str(input.file_path) };
    case "Edit": case "MultiEdit": return { action: LIVE.edit, parameter: str(input.file_path) };
    case "NotebookEdit": return { action: LIVE.edit, parameter: str(input.notebook_path) };
    case "Write": return { action: LIVE.write, parameter: str(input.file_path) };
    case "Bash": return { action: LIVE.run, parameter: str(input.command) };
    case "Grep": return { action: LIVE.search, parameter: str(input.pattern) };
    case "Glob": return { action: LIVE.find, parameter: str(input.pattern) };
    case "WebSearch": return { action: LIVE.web, parameter: str(input.query) };
    case "WebFetch": return { action: LIVE.fetch, parameter: str(input.url) };
    case "Agent": case "Task": return { action: LIVE.subagent, parameter: str(input.description) };
    case "Skill": return { action: LIVE.skill, parameter: str(input.skill) };
    case "TodoWrite": return { action: LIVE.todo, parameter: "" };
    default: return { action: LIVE.other, parameter: name };
  }
}

export type Progress = {
  // Replaces the checklist. Only the jobs that own a session's checklist call this.
  plan(steps: PlanStep[]): Promise<void>;
  // Sets one step's status and sends the whole checklist. Without a checklist, does nothing.
  step(content: string, status: PlanStatus): Promise<void>;
  // The run ended: every step not completed is canceled.
  end(): Promise<void>;
  // One raw line of the agent's output. Runs inside muted(), so it posts but never logs.
  live(line: string): void;
  // The station's agent ended: a live line still waiting for its window is dropped.
  quiet(): void;
  // A permanent line that ends the agent's turn.
  milestone(body: string): Promise<void>;
  thought(body: string): Promise<void>;
  // Called every minute while an agent runs: posts a check-in once nothing was posted for CHECK_IN_AFTER_MS.
  checkIn(minutes: number): void;
  link(label: string, url: string): Promise<void>;
  // Each check the agent ran, as a permanent row with its result, in order.
  ran(checks: Check[]): Promise<void>;
  summary(text: string): Promise<void>;
  // From now on live() maps the agent's TodoWrite to the checklist steps, and, after the first file edit, the headline.
  followTodos(): void;
  // Entries shown after the agent's steps. Sends the plan.
  tail(entries: PlanStep[]): Promise<void>;
  // The session's summary capped at HEADLINE_MAX; a repeat of the last value is skipped.
  headline(text: string): Promise<void>;
  // fn runs once, on the first file edit.
  onFirstWrite(fn: () => void): void;
  // Logs, by step name, what failed in the background since the last call. Call it outside muted().
  report(): void;
};

export function createProgress(o: {
  linear: Pick<Linear, "postActivity" | "postAction" | "setPlan" | "setSummary" | "addLink">;
  sessionId: string;
  redact(text: string): string;
  now(): number;
  after(ms: number, fn: () => void): () => void;
  log(step: string, err?: unknown): void;
  // A spec builder's ticket, since builders share the spec's session.
  prefix?: string;
}): Progress {
  const prefix = o.prefix ?? "";
  let steps: PlanStep[] | null = null;
  let lastPost = o.now();
  let lastLive = -Infinity;
  let pending: { action: string; parameter: string } | null = null;
  let cancelTimer: (() => void) | null = null;
  let following = false;
  let tailSteps: PlanStep[] = [];
  let lastHeadline = "";
  let firstWrite: (() => void) | null = null;
  // The headline says "Building" only once the agent has edited a file, so a triage or a discussion never does.
  let wrote = false;
  let doing = "";
  const background = new Map<string, unknown>();

  // The lines await these, in one queue, so they land in order and a checklist update never overtakes a later one.
  let queue = Promise.resolve();
  const send = (step: string, write: () => Promise<void>): Promise<void> => {
    const done = queue.then(write).catch((err) => { o.log(step, err); });
    queue = done;
    return done;
  };
  // The live line and check-ins are never awaited and stay out of that queue, so a slow one can't hold up the run.
  const sendInBackground = (step: string, write: () => Promise<void>) => {
    write().catch((err) => { if (!background.has(step)) background.set(step, err); });
  };
  const activity = (step: string, body: string, type: "thought" | "response") => {
    lastPost = o.now();
    return send(step, () => o.linear.postActivity(o.sessionId, { type, body: `${prefix}${body}` }));
  };
  const sendPlan = () => {
    if (!steps) return Promise.resolve();
    const plan = [...steps, ...tailSteps].map((s) => ({ ...s }));
    return send("updating the checklist", () => o.linear.setPlan(o.sessionId, plan));
  };

  // Linear renders the checklist and headline as plain text, so a backtick would show as one.
  const plain = (text: string, max: number) => cut(o.redact(text.replace(/`/g, "")).replace(/\s+/g, " ").trim(), max);
  const followTodoWrite = (input: Record<string, unknown>) => {
    const list = Array.isArray(input.todos) ? input.todos : [];
    steps = list.map((t) => ({
      content: plain(str(t?.content), STEP_MAX),
      status: TODO_STATUS[str(t?.status)] ?? "pending",
    }));
    void sendPlan();
    doing = str(list.find((t) => t?.status === "in_progress")?.activeForm);
    if (wrote && doing) void progress.headline(HEADLINE.building(doing));
  };

  const flush = () => {
    if (!pending) return;
    const { action, parameter } = pending;
    pending = null;
    lastLive = lastPost = o.now();
    sendInBackground("posting the live line",
      () => o.linear.postAction(o.sessionId, { action: `${prefix}${action}`, parameter, ephemeral: true }));
  };
  const quiet = () => {
    cancelTimer?.();
    cancelTimer = null;
    pending = null;
  };

  const progress: Progress = {
    plan(next) {
      steps = next.map((s) => ({ ...s }));
      return sendPlan();
    },
    step(content, status) {
      const s = steps?.find((s) => s.content === content);
      if (!s || s.status === status) return Promise.resolve();
      s.status = status;
      return sendPlan();
    },
    end() {
      const left = steps?.filter((s) => s.status !== "completed" && s.status !== "canceled") ?? [];
      if (left.length === 0) return Promise.resolve();
      for (const s of left) s.status = "canceled";
      return sendPlan();
    },
    live(line) {
      const use = toolUse(line);
      if (!use) return;
      if (WRITES.has(use.name) && !wrote) {
        wrote = true;
        if (following && doing) void progress.headline(HEADLINE.building(doing));
      }
      if (firstWrite && WRITES.has(use.name)) { const fn = firstWrite; firstWrite = null; fn(); }
      if (following && use.name === "TodoWrite") { followTodoWrite(use.input); return; }
      const d = describe(use.name, use.input);
      // Redacted before it is cut, so a cut can't leave part of a secret.
      const parameter = o.redact(d.parameter).replace(/\s+/g, " ").trim();
      pending = {
        action: o.redact(d.action),
        parameter: parameter.length <= PARAMETER_MAX ? parameter : `${parameter.slice(0, PARAMETER_MAX)}…`,
      };
      if (cancelTimer) return; // the waiting post takes the latest event
      const wait = lastLive + LIVE_EVERY_MS - o.now();
      if (wait <= 0) flush();
      else cancelTimer = o.after(wait, () => { cancelTimer = null; flush(); });
    },
    quiet,
    milestone(body) {
      quiet();
      return activity("posting a milestone", body, "response");
    },
    thought(body) {
      return activity("posting progress", body, "thought");
    },
    checkIn(minutes) {
      if (o.now() - lastPost < CHECK_IN_AFTER_MS) return;
      lastPost = o.now();
      sendInBackground("posting a check-in",
        () => o.linear.postActivity(o.sessionId, { type: "thought", body: `${prefix}${stillWorking(minutes)}`, ephemeral: true }));
    },
    link(label, url) {
      return send("adding a link", () => o.linear.addLink(o.sessionId, label, url));
    },
    ran(checks) {
      quiet();
      const one = (text: string) => cut(o.redact(text).replace(/\s+/g, " ").trim(), PARAMETER_MAX);
      for (const c of checks) {
        void send("posting a check", () => o.linear.postAction(o.sessionId, { action: `${prefix}${RAN}`, parameter: one(c.command), result: one(c.result) }));
      }
      return queue;
    },
    summary(text) {
      const t = text.replace(/\s+/g, " ").trim();
      if (!t) return Promise.resolve();
      const summary = t.length <= SUMMARY_MAX ? t : `${t.slice(0, SUMMARY_MAX - 1)}…`;
      return send("setting the summary", () => o.linear.setSummary(o.sessionId, summary));
    },
    report() {
      for (const [step, err] of background) o.log(step, err);
      background.clear();
    },
    followTodos() {
      following = true;
      steps ??= [];
    },
    tail(entries) {
      steps ??= [];
      tailSteps = entries.map((e) => ({ content: plain(e.content, STEP_MAX), status: e.status }));
      return sendPlan();
    },
    headline(text) {
      const t = plain(text, HEADLINE_MAX);
      if (!t || t === lastHeadline) return Promise.resolve();
      lastHeadline = t;
      return send("setting the summary", () => o.linear.setSummary(o.sessionId, t));
    },
    onFirstWrite(fn) {
      firstWrite = fn;
    },
  };
  return progress;
}
