import { readFileSync } from "node:fs";
import type { Ticket } from "./linear.ts";
import type { Check } from "./outcome.ts";
import { SafeError } from "./safe-error.ts";
import type { Finding } from "./stations/review.ts";
import { latestBrief, latestProposalOrBrief } from "./stations/triage.ts";

// One shell word, single-quoted.
export const sh = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

// The package install only; "" when the target has no package.json.
export function setupCommand(rootFiles: string[]): string {
  // The install doesn't need the Claude token; the agent is started separately and still gets it.
  const has = (f: string) => rootFiles.includes(f);
  if (!has("package.json")) return "";
  const install = has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile" : has("package-lock.json") ? "npm ci" : "npm install";
  return `unset CLAUDE_CODE_OAUTH_TOKEN; ${install}`;
}

// Read here and passed inline. Never use sandcastle's promptFile: it runs !`commands` found
// in the prompt, and ticket text is untrusted.
const read = (name: string) => readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8");
const templates = {
  implement: read("implement"), triage: read("triage"), plan: read("plan"), merge: read("merge"), review: read("review"), pr: read("pr"),
  work: read("work"), reply: read("reply"), fix: read("fix"),
};
const PERSONA = read("persona");

// One pass with a function, so placeholders or $-patterns inside ticket text stay literal.
const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name]);

const describe = (t: { identifier: string; title: string; description: string }) =>
  `Identifier: ${t.identifier}\nTitle: ${t.title}\n\nDescription:\n${t.description}`;

// The commits a review covers, as full SHAs.
export type Range = { base: string; head: string };

// What a spec's ticket gets beyond the ticket itself.
export type PromptExtra = {
  brief?: string; // the brief to work from, in place of the newest brief comment
  spec?: { identifier: string; title: string; description: string }; notes?: string; mergeFirst?: string;
  review?: { range: Range; claims: { summary: string; checks: Check[] }; earlier: Finding[] };
  findings?: Finding[]; // what a reviewer found, for a fix round
};

// Findings as a numbered list; the same shape wherever a prompt shows them.
const findingList = (fs: Finding[]) => fs.map((f, n) => `${n + 1}. [${f.axis}] \`${f.where}\`: ${f.text}`).join("\n");

// The agent types the range into a shell, so it carries only 40-hex SHAs.
const SHA = /^[0-9a-f]{40}$/;

function checkRange(r: Range) {
  if (!SHA.test(r.base) || !SHA.test(r.head)) throw new SafeError("Unsafe review range");
}

function reviewValues(r: NonNullable<PromptExtra["review"]>): Record<string, string> {
  checkRange(r.range);
  const checks = r.claims.checks.length
    ? `Checks:\n${r.claims.checks.map((c) => `- \`${c.command}\`: ${c.result}`).join("\n")}` : "Checks:\nNo checks reported.";
  return {
    BASE: r.range.base, HEAD: r.range.head, CLAIMS: `${r.claims.summary}\n\n${checks}`,
    EARLIER: r.earlier.length ? findingList(r.earlier) : "None. This is the first review.",
  };
}

// The ticket's comments and the session's earlier messages, oldest first.
function thread(ticket: Ticket, messages: { from: "person" | "agent"; body: string }[]) {
  return {
    COMMENTS: ticket.comments.length
      ? ticket.comments.map((c) => `--- ${c.author}${c.authorUrl ? ` (${c.authorUrl})` : ""}, ${c.createdAt}\n${c.body}`).join("\n\n")
      : "No comments.",
    EARLIER_MESSAGES: messages.length
      ? messages.map((m) => `--- ${m.from === "person" ? "Person" : "Agent"}\n${m.body}`).join("\n\n")
      : "No earlier messages.",
  };
}

// Ticket text goes in verbatim, never escaped or altered.
export function buildPrompt(
  kind: "implement" | "triage" | "review", ticket: Ticket, messages: { from: "person" | "agent"; body: string }[], appUserId: string,
  extra: PromptExtra = {},
): string {
  const brief = kind === "triage" ? latestProposalOrBrief(ticket.comments, appUserId) : latestBrief(ticket.comments, appUserId);
  const values: Record<string, string> = {
    IDENTIFIER: ticket.identifier, URL: ticket.url, TITLE: ticket.title, DESCRIPTION: ticket.description,
    BRIEF: extra.brief ?? (brief ? `--- ${brief.createdAt}\n${brief.body}` : "No agent brief."), ...thread(ticket, messages),
    SPEC: extra.spec ? describe(extra.spec) : "No spec.",
    WAVE_NOTES: extra.notes ?? "No wave notes.",
    MERGE_FIRST: extra.mergeFirst ? `Merge this branch first: ${extra.mergeFirst}` : "Nothing.", PERSONA,
    FINDINGS: extra.findings?.length ? findingList(extra.findings) : "None. This is the first round.",
  };
  if (kind === "review") {
    if (!extra.review) throw new SafeError("Unsafe review range");
    Object.assign(values, reviewValues(extra.review));
  }
  return fill(templates[kind], values);
}

// The working session's prompt. Without a ledger, an old brief or proposal from an in-flight ticket stands in for it.
export function buildWorkPrompt(
  ticket: Ticket, messages: { from: "person" | "agent"; body: string }[], me: string,
  o: { inTriage: boolean; ledger: string | null; request: string | null },
): string {
  const old = o.ledger === null ? latestProposalOrBrief(ticket.comments, me) : null;
  return fill(templates.work, {
    IDENTIFIER: ticket.identifier, URL: ticket.url, TITLE: ticket.title, DESCRIPTION: ticket.description, ...thread(ticket, messages),
    REQUEST: o.request ?? "No request in words.", TICKET_STATE: o.inTriage ? "Triage" : "Not in Triage",
    LEDGER: o.ledger ?? (old ? `--- ${old.createdAt}\n${old.body}` : "No ledger yet."), PERSONA,
  });
}

// A person's reply, sent into the working session where it stopped.
export const buildReplyPrompt = (reply: string): string => fill(templates.reply, { REPLY: reply });

// A review fix round, sent into the working session that wrote the code.
export const buildFixPrompt = (findings: Finding[]): string => fill(templates.fix, { FINDINGS: findingList(findings) });

// One ticket's part of the PR writer's prompt.
export type PrWork = { identifier: string; title: string; description: string; brief: string | null; summary: string };

export function buildPrPrompt(o: { range: Range; work: PrWork[]; spec?: { identifier: string; title: string; description: string } }): string {
  checkRange(o.range);
  const items = o.work.map((w) =>
    `--- ${w.identifier}: ${w.title}\n${w.description}\nAgent brief:\n${w.brief ?? "No agent brief."}\nImplementer summary:\n${w.summary}`);
  return fill(templates.pr, {
    BASE: o.range.base, HEAD: o.range.head, WORK: [...(o.spec ? [describe(o.spec)] : []), ...items].join("\n\n"),
  });
}

export function buildPlanPrompt(spec: Ticket, wave: { ticket: Ticket; triaged: boolean }[], appUserId: string): string {
  const tickets = wave.map(({ ticket: t, triaged }) => {
    const brief = latestBrief(t.comments, appUserId);
    return `--- ${t.identifier}${triaged ? "" : " (not triaged yet)"}\nTitle: ${t.title}\n\nDescription:\n${t.description}\n\nAgent brief:\n${brief?.body ?? "No agent brief."}`;
  }).join("\n\n");
  return fill(templates.plan, { SPEC: describe(spec), TICKETS: tickets, PERSONA });
}

const SAFE = {
  identifier: /^[A-Za-z0-9]+-\d+$/,
  id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  branch: /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/, // never a leading -: git would read an option
};

// A ticket's branch, or (without identifier and id) another branch such as the default one.
export type MergeItem = { branch: string } & ({ identifier: string; id: string } | { identifier?: undefined; id?: undefined });

// The agent types these commands into a shell, so they carry only shell-safe tokens: no ticket title.
export function buildMergePrompt(items: MergeItem[], into: string): string {
  const safe = SAFE.branch.test(into) && items.every((i) => SAFE.branch.test(i.branch) &&
    (i.identifier === undefined && i.id === undefined || SAFE.identifier.test(i.identifier ?? "") && SAFE.id.test(i.id ?? "")));
  if (!safe) throw new SafeError("Unsafe merge item");
  const list = items.map((i, n) => `${n + 1}. git merge --no-ff ${i.id === undefined
    ? `-m "Merge ${i.branch}"` : `-m "Merge ${i.identifier}" -m "Factory-Ticket: ${i.id}"`} ${i.branch}`).join("\n");
  return fill(templates.merge, { INTO: into, ITEMS: list, PERSONA });
}
