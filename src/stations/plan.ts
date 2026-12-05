import { z } from "zod";
import type { AgentInput, GitDeps, Kit } from "../foreman.ts";
import type { Child, Ticket } from "../linear.ts";
import { buildPlanPrompt } from "../prompt.ts";
import { isTriagedReady } from "./triage.ts";

export const PLAN_BRANCH = "factory-plan";
export const PLAN_MODEL = "claude-sonnet-5-5";
export const PLAN_TIMEOUT_MS = 30 * 60_000;

export const planSchema = z.object({
  notes: z.string().min(1),
  holdBack: z.array(z.object({ identifier: z.string(), reason: z.string() })),
});
export type PlanResult = z.infer<typeof planSchema>;

export async function plan(
  spec: Ticket,
  wave: Child[],
  tickets: Ticket[],
  kit: Pick<Kit, "me" | "log" | "watch">,
  deps: { git: Pick<GitDeps, "prepareBranch">; runPlan(a: AgentInput): Promise<PlanResult> },
  specBranch: string,
): Promise<{ wave: Child[]; notes: string }> {
  await deps.git.prepareBranch({ branch: PLAN_BRANCH, continueFrom: false, openPr: null }, specBranch);
  kit.log("running the planner");
  const out = planSchema.parse(await kit.watch(
    PLAN_BRANCH,
    buildPlanPrompt(spec, tickets.map((ticket) => ({
      ticket,
      triaged: isTriagedReady(ticket.comments, kit.me),
    })), kit.me),
    PLAN_TIMEOUT_MS,
    deps.runPlan,
  ));
  const held = new Set(out.holdBack.map((h) => h.identifier));
  const kept = wave.filter((c) => !held.has(c.identifier));
  return { wave: kept.length === 0 ? [wave[0]] : kept, notes: out.notes };
}
