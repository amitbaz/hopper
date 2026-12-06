import { z } from "zod";
import type { AgentInput, GitDeps, Kit } from "../foreman.ts";
import { decisionSchema } from "../ledger.ts";
import type { Ticket } from "../linear.ts";
import { checkSchema, chooseBranch, WONTFIX_WHY, type resultSchema } from "../outcome.ts";
import { buildWorkPrompt } from "../prompt.ts";
import type { Station, Transcript } from "../sandbox.ts";
import { decideBody } from "../voice.ts";
import { countWork, type Work } from "./implement.ts";

export const WORK_MODEL = "claude-opus-5-5";
export const WORK_TIMEOUT_MS = 120 * 60_000;
export const REPLY_TIMEOUT_MS = 60 * 60_000;

// The cumulative list across rounds; prompts/work.md states this cap.
export const DECISIONS_MAX = 12;
// The hand-off's own text; prompts/work.md states this cap.
export const SUMMARY_MAX = 300;
const text = z.string().min(1);
// Only the person's decisions are ever open: one of mine is a call already made.
const decisions = z.array(decisionSchema.transform((d) => (d.by === "me" ? { ...d, open: false } : d))).max(DECISIONS_MAX).default([]);
const headline = z.string().min(1).max(60);
const openOnes = (ds: z.infer<typeof decisions>) => ds.filter((d) => d.by === "you" && d.open);

// The working session's one result: a discussion answer, a triage verdict, a round of open decisions, or a finished build.
export const workSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("answer"), answer: text, decisions }),
  z.object({
    status: z.literal("verdict"), verdict: z.enum(["ready", "needs-info", "human", "wontfix"]), why: z.enum(WONTFIX_WHY).optional(),
    headline, message: text, brief: text, decisions,
  }),
  z.object({ status: z.literal("ask"), lead: text, brief: text, decisions })
    .refine((r) => { const n = openOnes(r.decisions).length; return n >= 1 && n <= 5; }),
  z.object({ status: z.literal("done"), headline, summary: text.max(SUMMARY_MAX), checks: z.array(checkSchema).default([]), brief: text, decisions }),
]);
export type WorkResult = z.infer<typeof workSchema>;

export const WORK_STATION: Station<WorkResult> = { name: "work", model: WORK_MODEL, schema: workSchema, timeoutMs: WORK_TIMEOUT_MS };

export type WorkRun = Omit<Work, "result"> & { result?: WorkResult; sessionId: string | null };
type RunWork = (a: AgentInput & { resume?: string; restore?: Transcript }) => Promise<{ result: WorkResult; sessionId: string | null }>;

// An earlier job's working session to continue, with the person messages it has not read as a reply.
export type Continue = { sessionId: string; branch: string; restore: Transcript; prompt: string };

// The working session on the ticket's branch: it reads the request and decides what to do. Counts what it added.
// With `saved` on the same branch it continues that session instead, and starts a fresh one only if that fails.
export async function work(
  ticket: Ticket, kit: Kit,
  deps: { git: Pick<GitDeps, "lookBranch" | "prepareBranch" | "head" | "countCommits">; runWork: RunWork },
  isStopped: () => Promise<boolean>,
  o: { inTriage: boolean; ledger: string | null; request: string | null; limitMs?: number; saved?: Continue },
): Promise<WorkRun> {
  const { git } = deps;
  const run: WorkRun = { newCommits: 0, toDeliver: 0, error: false, stopped: false, sessionId: null };
  let start: string | undefined;
  try {
    run.choice = chooseBranch(ticket.branchName, git.lookBranch);
    start = await git.prepareBranch(run.choice);
    const limitMs = o.limitMs ?? WORK_TIMEOUT_MS;
    let out: Awaited<ReturnType<RunWork>> | undefined;
    const saved = o.saved?.branch === run.choice.branch ? o.saved : undefined;
    if (saved) {
      kit.log("resuming the saved session");
      try {
        out = await kit.watch(run.choice.branch, saved.prompt, limitMs,
          (a) => deps.runWork({ ...a, resume: saved.sessionId, restore: saved.restore }));
      } catch (err) {
        kit.log("resuming the saved session", err);
        // A stop is not retried: the check below reports it.
        if (await isStopped()) throw err;
      }
    }
    if (!out) {
      kit.log("running the agent");
      out = await kit.watch(run.choice.branch, buildWorkPrompt(ticket, kit.messages, kit.me, o), limitMs, (a) => deps.runWork(a));
    }
    run.result = out.result;
    run.sessionId = out.sessionId;
  } catch (err) {
    run.error = true;
    kit.log("the run", err);
  }
  if (start === undefined || !run.choice) return run;
  // Without this answer a PR could be opened against the person's wish, so it counts as an error.
  try { if (await isStopped()) run.stopped = true; } catch (err) { run.error = true; kit.log("checking Linear", err); }
  run.start = start;
  await countWork(git, run, undefined, kit.log);
  return run;
}

// Continues the working session in place, with a reply or a fix round; without a session id, starts a new one
// on the branch as the sandbox holds it. The caller logs a failure.
export function resumeWork(
  kit: Kit, deps: { runWork: RunWork }, o: { branch: string; sessionId?: string; prompt: string; limitMs: number },
): Promise<{ result: WorkResult; sessionId: string | null }> {
  return kit.watch(o.branch, o.prompt, o.limitMs, (a) => deps.runWork({ ...a, resume: o.sessionId }));
}

// The result in the review loop's terms: anything but a finished build stops it with a message.
export function asLoopResult(r: WorkResult): z.infer<typeof resultSchema> {
  switch (r.status) {
    case "done": return { status: "done", summary: r.summary, checks: r.checks };
    case "ask": return { status: "blocked", question: decideBody(r.lead, openOnes(r.decisions)) };
    case "answer": return { status: "blocked", question: r.answer };
    case "verdict": return { status: "blocked", question: r.message };
  }
}
