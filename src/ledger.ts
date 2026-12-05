import { z } from "zod";
import type { Linear } from "./foreman.ts";
import type { PlanStep } from "./agent-session.ts";
import type { Ticket } from "./linear.ts";
import { DECISION, STEP_MAX } from "./voice.ts";

// The ledger is one comment on the ticket: every decision made on it, then the brief.
export const LEDGER_HEADER = "*Decisions*";

export const decisionSchema = z.object({
  by: z.enum(["you", "me"]),
  open: z.boolean().default(false),
  text: z.string().min(1).max(200),
  why: z.string().min(1).max(300),
  where: z.string().max(200).optional(),
});
export type Decision = z.infer<typeof decisionSchema>;

const line = (d: Decision) => {
  const label = d.open ? DECISION.open : d.by === "you" ? DECISION.yours : DECISION.mine;
  return `- ${label}: ${d.text.replace(/\.$/, "")}. ${d.why}${d.where ? ` (${d.where})` : ""}`;
};

// Without a brief, the fold is left out.
export const renderLedger = (decisions: Decision[], brief: string): string =>
  `${LEDGER_HEADER}\n\n${decisions.length ? decisions.map(line).join("\n") : "No decisions yet."}${brief ? `\n\n+++ Brief\n${brief}\n+++` : ""}`;

// The brief a ledger folds, or "" without one. Linear may store the fold's `+++` as `>>>`.
export const briefOf = (body: string): string => /\n(?:\+\+\+|>>>) Brief\n([^]*?)\n(?:\+\+\+|>>>)\s*$/.exec(body)?.[1] ?? "";

// The newest own comment that starts with the header: comments are only trusted from the app's own user.
export function findLedger(comments: Ticket["comments"], me: string): { id: string; body: string } | null {
  const mine = comments.filter((c) => c.authorId === me && c.body.startsWith(LEDGER_HEADER));
  const c = mine.reduce<(typeof mine)[number] | undefined>((a, b) => (!a || Date.parse(b.createdAt) >= Date.parse(a.createdAt) ? b : a), undefined);
  return c ? { id: c.id, body: c.body } : null;
}

export async function writeLedger(
  linear: Pick<Linear, "postComment" | "updateComment">, ticket: Pick<Ticket, "id" | "comments">, me: string, body: string,
  knownId?: string | null,
): Promise<string> {
  const id = knownId ?? findLedger(ticket.comments, me)?.id;
  if (!id) return linear.postComment(ticket.id, body);
  await linear.updateComment(id, body);
  return id;
}

export const cut = (s: string, max = STEP_MAX) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// The card shows at most this many decisions; the ledger keeps them all.
export const CARD_DECISIONS_MAX = 5;

// The session's plan: the decisions, in order, the first open one in progress. Past the cap, every open decision
// stays and the newest settled ones fill the rest.
export function planEntries(decisions: Decision[]): PlanStep[] {
  const room = Math.max(0, CARD_DECISIONS_MAX - decisions.filter((d) => d.open).length);
  const settled = decisions.filter((d) => !d.open);
  const shown = new Set([...decisions.filter((d) => d.open), ...(room ? settled.slice(-room) : [])]);
  let first = true;
  return decisions.filter((d) => shown.has(d)).map((d): PlanStep => {
    if (d.by === "me") return { content: cut(`${DECISION.mine}: ${d.text}`), status: "completed" };
    if (!d.open) return { content: cut(`${DECISION.yours}: ${d.text}`), status: "completed" };
    const status = first ? "inProgress" : "pending";
    first = false;
    return { content: cut(`${DECISION.open}: ${d.text}`), status };
  });
}
