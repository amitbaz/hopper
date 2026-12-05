import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildFixPrompt, buildMergePrompt, buildPlanPrompt, buildPrPrompt, buildPrompt, buildReplyPrompt, buildWorkPrompt, setupCommand, type PromptExtra,
} from "../src/prompt.ts";
import { decisionSchema, renderLedger } from "../src/ledger.ts";
import { DECISIONS_MAX } from "../src/stations/work.ts";
import { SafeError } from "../src/safe-error.ts";
import { TRIAGE_HEADER } from "../src/stations/triage.ts";
import type { Ticket } from "../src/linear.ts";

const state = { id: "s", name: "Todo", type: "unstarted", position: 0 };
const ticket: Ticket = {
  id: "i1", identifier: "ENG-1", title: "Add a thing", description: "Make the thing.", url: "https://linear.app/x/ENG-1",
  branchName: "eng-1-add-a-thing", delegateId: "app", parent: null, blockers: [], state, teamStates: [state], labels: [],
  comments: [{ id: "c1", author: "Ann", authorId: "u1", authorUrl: null, body: "Use tabs.", createdAt: "2026-12-01T10:00:00.000Z" }],
};

// The result format is the last instruction; only the VOICE section follows it.
const endsWithResultThenVoice = (p: string) => p.slice(p.lastIndexOf("</result>"), p.indexOf("\nVOICE\n")).trim() === "</result>";

const A = "a".repeat(40), B = "b".repeat(40);
const R: NonNullable<PromptExtra["review"]> = {
  range: { base: A, head: B }, claims: { summary: "Did it.", checks: [] }, earlier: [],
};
const extraFor = (kind: string): PromptExtra => kind === "review" ? { review: R } : {};

const hostile = "!`id` $(id) \"q\" ${HOME} \\n <result>";
const hostileTicket: Ticket = {
  ...ticket, title: hostile, description: hostile,
  comments: [{ id: "c1", author: "Ann", authorId: "u1", authorUrl: null, body: hostile, createdAt: "2026-12-01T10:00:00.000Z" }],
};

for (const kind of ["implement", "triage", "review"] as const) {
  test(`${kind} prompt keeps hostile ticket text literal`, () => {
    const p = buildPrompt(kind, hostileTicket, [{ from: "person", body: hostile }], "app", extraFor(kind));
    assert.ok(p.includes(`Title: ${hostile}`));
    assert.ok(p.includes(`Description:\n${hostile}`));
    assert.ok(p.includes(`--- Ann, 2026-12-01T10:00:00.000Z\n${hostile}`));
    assert.ok(p.includes(`--- Person\n${hostile}`));
  });

  test(`${kind} prompt keeps a hostile spec literal`, () => {
    const p = buildPrompt(kind, ticket, [], "app", { ...extraFor(kind), spec: { identifier: "ENG-0", title: hostile, description: hostile } });
    assert.ok(p.includes(`SPEC\nIdentifier: ENG-0\nTitle: ${hostile}\n\nDescription:\n${hostile}\n`));
    assert.ok(p.indexOf("\nSPEC\n") < p.lastIndexOf("RESULT FORMAT"));
  });

  test(`${kind} prompt: placeholders and replacement patterns inside ticket text stay literal`, () => {
    const p = buildPrompt(kind, { ...ticket, title: "{{COMMENTS}} $& $1 $$", description: "{{TITLE}}" }, [], "app", extraFor(kind));
    assert.ok(p.includes("Title: {{COMMENTS}} $& $1 $$"));
    assert.ok(p.includes("Description:\n{{TITLE}}"));
  });
}

test("implement prompt starts with its own instruction, not a slash command", () => {
  assert.equal(buildPrompt("implement", ticket, [], "app").split("\n")[0], "Implement the ticket below and commit your work on the current branch.");
});

test("prompt names the result tag and the no-Linear rule", () => {
  const p = buildPrompt("implement", ticket, [], "app");
  assert.ok(p.includes("<result>"));
  assert.ok(p.includes("Do not use Linear"));
  assert.ok(p.includes('"status": "done"'));
  assert.ok(p.includes('"status": "blocked"'));
});

test("prompt puts fixed instructions before the ticket data and carries comments and messages", () => {
  const p = buildPrompt("implement", ticket, [{ from: "person", body: "Which db?" }, { from: "agent", body: "Postgres or sqlite?" }], "app");
  assert.ok(p.indexOf("Do not use Linear") < p.indexOf("Add a thing"));
  assert.ok(p.includes("Ann"));
  assert.ok(p.includes("2026-12-01T10:00:00.000Z"));
  assert.ok(p.includes("Use tabs."));
  assert.ok(p.includes("Postgres or sqlite?"));
  assert.ok(p.indexOf("Which db?") < p.indexOf("Postgres or sqlite?"));
});

test("prompt with no comments or messages says so and still ends with the result format, then the voice", () => {
  const p = buildPrompt("implement", { ...ticket, comments: [] }, [], "app");
  assert.match(p, /No comments/);
  assert.match(p, /No earlier messages/);
  assert.ok(endsWithResultThenVoice(p));
});

test("the prompt lives in prompts/implement.md and every placeholder in it is filled", () => {
  const template = readFileSync(new URL("../prompts/implement.md", import.meta.url), "utf8");
  assert.deepEqual([...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]),
    ["IDENTIFIER", "URL", "TITLE", "DESCRIPTION", "BRIEF", "COMMENTS", "EARLIER_MESSAGES", "SPEC", "WAVE_NOTES", "MERGE_FIRST", "FINDINGS", "PERSONA"]);
  assert.doesNotMatch(buildPrompt("implement", ticket, [], "app"), /\{\{\w+\}\}/);
});

const brief = `${TRIAGE_HEADER}\n\n## Agent Brief\n**Summary:** add the thing`;
const briefed: Ticket = {
  ...ticket,
  comments: [
    ...ticket.comments,
    { id: "c1", author: "Bot", authorId: "app", authorUrl: null, body: brief, createdAt: "2026-12-01T11:00:00.000Z" },
  ],
};

test("implement prompt carries the app's latest brief under AGENT BRIEF, and the contract rule", () => {
  const p = buildPrompt("implement", briefed, [], "app");
  assert.ok(p.includes(`AGENT BRIEF\n--- 2026-12-01T11:00:00.000Z\n${brief}\n`));
  assert.ok(p.indexOf("AGENT BRIEF") < p.indexOf("COMMENTS"));
  assert.ok(p.includes("If an agent brief is given, it is the contract"));
  assert.ok(p.includes("A person's comments or replies newer than the brief take precedence over it where they conflict."));
});

test("implement prompt still carries a brief written under the old header", () => {
  const old = "> *This was generated by AI during triage.*\n\n## Agent Brief\n**Summary:** old one";
  const t: Ticket = { ...ticket, comments: [...ticket.comments, { id: "c1", author: "Bot", authorId: "app", authorUrl: null, body: old, createdAt: "2026-12-01T11:00:00.000Z" }] };
  assert.ok(buildPrompt("implement", t, [], "app").includes(`AGENT BRIEF\n--- 2026-12-01T11:00:00.000Z\n${old}\n`));
});

test("implement prompt says there is no brief when the app has posted none", () => {
  assert.ok(buildPrompt("implement", ticket, [], "app").includes("AGENT BRIEF\nNo agent brief.\n"));
  assert.ok(buildPrompt("implement", briefed, [], "other-app").includes("AGENT BRIEF\nNo agent brief.\n"));
});

test("triage prompt has no slash command, the no-Linear rule and every result status", () => {
  const p = buildPrompt("triage", ticket, [{ from: "agent", body: "Which db?" }], "app");
  assert.ok(!p.startsWith("/"));
  assert.ok(p.includes("Add a thing"));
  assert.ok(p.includes("Make the thing."));
  assert.ok(p.includes("Use tabs."));
  assert.ok(p.includes("Which db?"));
  assert.ok(p.includes("Do not use Linear"));
  assert.ok(p.indexOf("Do not use Linear") < p.indexOf("Add a thing"));
  assert.ok(p.includes("<result>"));
  for (const s of ["ready", "propose", "needs-info", "human", "wontfix"]) assert.ok(p.includes(`"status": "${s}"`), s);
  assert.ok(p.includes("## Agent Brief"));
  assert.ok(p.includes("## Triage Notes"));
  assert.ok(endsWithResultThenVoice(p));
});

test("the triage prompt lives in prompts/triage.md and every placeholder in it is filled", () => {
  const template = readFileSync(new URL("../prompts/triage.md", import.meta.url), "utf8");
  assert.deepEqual([...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]),
    ["IDENTIFIER", "URL", "TITLE", "DESCRIPTION", "BRIEF", "COMMENTS", "EARLIER_MESSAGES", "SPEC", "WAVE_NOTES", "PERSONA"]);
  assert.doesNotMatch(buildPrompt("triage", ticket, [], "app"), /\{\{\w+\}\}/);
});

test("triage prompt includes prior Design Proposal and propose guidance; implement prompt ignores Design Proposal", () => {
  const proposal = `${TRIAGE_HEADER}\n\n## Design Proposal\n**Summary:** Pick approach A`;
  const proposed: Ticket = {
    ...ticket,
    comments: [
      ...ticket.comments,
      { id: "c1", author: "Bot", authorId: "app", authorUrl: null, body: proposal, createdAt: "2026-12-01T11:00:00.000Z" },
    ],
  };
  const tp = buildPrompt("triage", proposed, [], "app");
  assert.ok(tp.includes(`PRIOR BRIEF OR PROPOSAL\n--- 2026-12-01T11:00:00.000Z\n${proposal}\n`));
  assert.ok(tp.indexOf("PRIOR BRIEF OR PROPOSAL") < tp.indexOf("COMMENTS (oldest first)"));
  assert.ok(tp.includes('"status": "propose"'));
  assert.ok(tp.includes("**Design decisions:**"));

  const ip = buildPrompt("implement", proposed, [], "app");
  assert.ok(ip.includes("AGENT BRIEF\nNo agent brief.\n"));
});

test("implement prompt: no spec, no notes and nothing first by default", () => {
  const p = buildPrompt("implement", ticket, [], "app");
  assert.ok(p.includes("SPEC\nNo spec.\n"));
  assert.ok(p.includes("WAVE NOTES\nNo wave notes.\n"));
  assert.ok(p.includes("BEFORE YOU START\nNothing.\n"));
});

test("triage prompt: no spec and no notes by default; carries hostile notes verbatim after the spec, before the result format", () => {
  const d = buildPrompt("triage", ticket, [], "app");
  assert.ok(d.includes("SPEC\nNo spec.\n"));
  assert.ok(d.includes("WAVE NOTES\nNo wave notes.\n"));
  const p = buildPrompt("triage", ticket, [], "app", { notes: hostile });
  assert.ok(p.includes(`WAVE NOTES\n${hostile}\n`));
  assert.ok(p.indexOf("\nSPEC\n") < p.indexOf("\nWAVE NOTES\n"));
  assert.ok(p.indexOf("\nWAVE NOTES\n") < p.lastIndexOf("RESULT FORMAT"));
});

test("implement prompt carries hostile notes and the merge-first branch verbatim, and their rules", () => {
  const p = buildPrompt("implement", ticket, [], "app", { notes: hostile, mergeFirst: "amy/eng-0-spec" });
  assert.ok(p.includes(`WAVE NOTES\n${hostile}\n`));
  assert.ok(p.includes("BEFORE YOU START\nMerge this branch first: amy/eng-0-spec\n"));
  assert.ok(p.includes("The spec is context: do not build other parts of it."));
  assert.ok(p.includes("Wave notes are binding"));
  assert.ok(p.includes("git merge <that branch>"));
});

const untriaged: Ticket = { ...ticket, id: "i3", identifier: "ENG-3", title: "Third", description: hostile, comments: [] };

test("plan prompt: the spec, every ticket with its brief, untriaged ones marked", () => {
  const p = buildPlanPrompt({ ...ticket, identifier: "ENG-0", title: "The spec", description: hostile },
    [{ ticket: briefed, triaged: true }, { ticket: untriaged, triaged: false }], "app");
  assert.ok(!p.startsWith("/"));
  assert.ok(p.includes(`SPEC\nIdentifier: ENG-0\nTitle: The spec\n\nDescription:\n${hostile}\n`));
  assert.ok(p.includes("--- ENG-1\nTitle: Add a thing\n"));
  assert.ok(p.includes(brief));
  assert.ok(p.includes(`--- ENG-3 (not triaged yet)\nTitle: Third\n\nDescription:\n${hostile}\n\nAgent brief:\nNo agent brief.`));
  assert.ok(p.indexOf("ENG-1") < p.indexOf("ENG-3"));
  assert.ok(p.includes('"holdBack"'));
  assert.ok(endsWithResultThenVoice(p));
  assert.doesNotMatch(p, /\{\{\w+\}\}/);
});

const U1 = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const U2 = "7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const mergeItems = [{ branch: "amy/eng-1-add-it", identifier: "ENG-1", id: U1 }, { branch: "amy/eng-2", identifier: "ENG-2", id: U2 }];

test("merge prompt: the branch under INTO, then each exact command in order, with no ticket title", () => {
  const p = buildMergePrompt(mergeItems, "amy/eng-0-spec");
  assert.ok(!p.startsWith("/"));
  assert.ok(p.includes("INTO\namy/eng-0-spec\n"));
  const first = `1. git merge --no-ff -m "Merge ENG-1" -m "Factory-Ticket: ${U1}" amy/eng-1-add-it`;
  const second = `2. git merge --no-ff -m "Merge ENG-2" -m "Factory-Ticket: ${U2}" amy/eng-2`;
  assert.ok(p.includes(`${first}\n${second}\n`));
  assert.ok(p.indexOf("\nINTO\n") < p.indexOf(first));
  assert.ok(p.includes("git commit --no-edit"));
  assert.ok(!p.includes("Add it"));
  assert.ok(p.includes('"unmergedReason"'));
  assert.ok(endsWithResultThenVoice(p));
  assert.doesNotMatch(p, /\{\{\w+\}\}/);
});

test("merge prompt: a branch that is no ticket merges without a trailer", () => {
  const p = buildMergePrompt([{ branch: "main" }], "amy/eng-0-spec");
  assert.ok(p.includes('ITEMS (run in this order)\n1. git merge --no-ff -m "Merge main" main\n'));
  assert.ok(!p.includes("Factory-Ticket: "));
  assert.throws(() => buildMergePrompt([{ branch: "ma$(id)in" }], "amy/eng-0-spec"), { name: "SafeError" });
});

test("merge prompt: an unsafe identifier, id, branch or into throws SafeError", () => {
  const bad = (i: Partial<typeof mergeItems[number]>, into = "amy/eng-0-spec") =>
    assert.throws(() => buildMergePrompt([{ ...mergeItems[0], ...i }], into), (e: Error) => e.name === "SafeError" && !e.message.includes("$"));
  bad({ identifier: "ENG-1$(id)" });
  bad({ identifier: "ENG 1" });
  bad({ id: "u-1" });
  bad({ id: `${U1}" x` });
  bad({ branch: "amy/$(id)" });
  bad({ branch: "a`id`" });
  bad({}, "spec; id");
  bad({ branch: "--upload-pack=x" }); // an option to git merge
  bad({}, "-b");
  bad({}, "");
});

test("setupCommand installs packages only, never skills", () => {
  assert.equal(setupCommand(["package.json", "pnpm-lock.yaml", "package-lock.json"]), "unset CLAUDE_CODE_OAUTH_TOKEN; pnpm install --frozen-lockfile");
  assert.equal(setupCommand(["package.json", "package-lock.json"]), "unset CLAUDE_CODE_OAUTH_TOKEN; npm ci");
  assert.equal(setupCommand(["package.json"]), "unset CLAUDE_CODE_OAUTH_TOKEN; npm install");
  assert.doesNotMatch(setupCommand(["package.json"]), /skills/);
});

test("setupCommand without package.json is empty", () => {
  assert.equal(setupCommand(["README.md", "pnpm-lock.yaml"]), "");
});

const persona = readFileSync(new URL("../prompts/persona.md", import.meta.url), "utf8");

test("persona.md names no Foreman and holds no placeholder", () => assert.doesNotMatch(persona, /hopper|\{\{/i));

for (const [name, build] of [
  ["implement", () => buildPrompt("implement", ticket, [], "app")],
  ["triage", () => buildPrompt("triage", ticket, [], "app")],
  ["review", () => buildPrompt("review", ticket, [], "app", { review: R })],
  ["plan", () => buildPlanPrompt(ticket, [{ ticket, triaged: true }], "app")],
  ["merge", () => buildMergePrompt(mergeItems, "amy/eng-0-spec")],
] as const) {
  test(`${name} prompt fills every placeholder`, () => assert.doesNotMatch(build(), /\{\{|undefined/));

  test(`${name} prompt carries the persona under VOICE, after RESULT FORMAT`, () => {
    const p = build();
    assert.ok(p.includes(`VOICE\nWrite every field a person reads in this voice.\n\n${persona}`));
    assert.ok(p.indexOf(persona) > p.lastIndexOf("RESULT FORMAT"));
  });
}

for (const kind of ["implement", "triage", "review"] as const) {
  test(`${kind} prompt carries the ticket URL and each comment author's profile URL`, () => {
    const t: Ticket = { ...ticket, comments: [{ ...ticket.comments[0], authorUrl: "https://linear.app/x/profiles/ann" }] };
    const p = buildPrompt(kind, t, [], "app", extraFor(kind));
    assert.ok(p.includes("Identifier: ENG-1\nURL: https://linear.app/x/ENG-1\n"));
    assert.ok(p.includes("--- Ann (https://linear.app/x/profiles/ann), 2026-12-01T10:00:00.000Z\nUse tabs."));
  });

  test(`${kind} prompt: a description asking for the persona stays literal`, () => {
    const p = buildPrompt(kind, { ...ticket, description: "{{PERSONA}} $&" }, [], "app", extraFor(kind));
    assert.ok(p.includes("Description:\n{{PERSONA}} $&\n"));
    assert.equal(p.split(persona).length - 1, 1);
  });
}

test("implement and triage prompts give their fields a shape", () => {
  const ip = buildPrompt("implement", ticket, [], "app");
  assert.ok(ip.includes("**How I checked**"));
  assert.ok(ip.includes("+++ Details"));
  assert.ok(buildPrompt("triage", ticket, [], "app").includes("numbered"));
});

test("review prompt: an unsafe range throws", () => {
  for (const range of [{ base: "main; rm -rf /", head: B }, { base: A, head: "HEAD" }, { base: A, head: `${B}\n` }])
    assert.throws(() => buildPrompt("review", ticket, [], "app", { review: { ...R, range } }), SafeError);
  assert.throws(() => buildPrompt("review", ticket, [], "app"), SafeError);
});

test("review prompt: with no earlier findings says so", () => {
  const p = buildPrompt("review", ticket, [], "app", { review: R });
  assert.ok(p.includes("EARLIER FINDINGS\nNone. This is the first review.\n"));
  assert.ok(p.includes("CLAIMS\nDid it.\n\nChecks:\nNo checks reported.\n"));
});

test("review prompt: fills every placeholder", () => {
  const p = buildPrompt("review", ticket, [], "app", { review: R });
  assert.doesNotMatch(p, /\{\{|undefined/);
  assert.ok(p.includes(`git diff ${A}...${B}`));
});

test("implement prompt names no skill", () => {
  assert.doesNotMatch(buildPrompt("implement", ticket, [], "app"), /\/implement|\/pr\b|\/tdd|skill/);
});

test("implement prompt: no findings says it is the first round", () => {
  const p = buildPrompt("implement", ticket, [], "app");
  assert.ok(p.includes("REVIEW FINDINGS\nNone. This is the first round.\n"));
  assert.doesNotMatch(p, /\{\{|undefined/);
});

test("implement prompt: findings are a numbered list", () => {
  const findings = [{ blocking: true, axis: "brief" as const, where: "src/a.ts:3", text: "Missing 404." }];
  assert.ok(buildPrompt("implement", ticket, [], "app", { findings }).includes("REVIEW FINDINGS\n1. [brief] `src/a.ts:3`: Missing 404.\n"));
});

const prWork = (description: string) => [
  { identifier: "ENG-1", title: "Add a thing", description, brief: "Do it.", summary: "Did it." },
  { identifier: "ENG-2", title: "Other", description: "d2", brief: null, summary: "Did that." },
];

test("pr prompt carries the range as SHAs and each work item", () => {
  const p = buildPrPrompt({
    range: { base: A, head: B }, work: prWork("Make it."),
    spec: { identifier: "ENG-0", title: "Spec", description: "The spec." },
  });
  assert.ok(p.includes(`git diff ${A}...${B}`));
  const work = p.slice(p.indexOf("\nWORK\n"), p.indexOf("\nRESULT FORMAT\n"));
  const at = (t: string) => work.indexOf(t);
  assert.ok(at("Identifier: ENG-0") >= 0 && at("The spec.") > at("Identifier: ENG-0"));
  assert.ok(at("--- ENG-1: Add a thing\nMake it.\nAgent brief:\nDo it.\nImplementer summary:\nDid it.") > at("The spec."));
  assert.ok(at("--- ENG-2: Other\nd2\nAgent brief:\nNo agent brief.\nImplementer summary:\nDid that.") > at("--- ENG-1"));
  assert.ok(!p.includes("{{") && !p.includes("undefined"));
});

test("pr prompt: an unsafe range throws SafeError", () => {
  for (const range of [{ base: "main; rm -rf /", head: B }, { base: A, head: "HEAD" }, { base: A, head: `${B}\n` }])
    assert.throws(() => buildPrPrompt({ range, work: prWork("d") }), SafeError);
});

test("pr prompt: a description asking for {{WORK}} stays literal", () => {
  const p = buildPrPrompt({ range: { base: A, head: B }, work: prWork("{{WORK}} {{BASE}} $& $1") });
  assert.ok(p.includes("--- ENG-1: Add a thing\n{{WORK}} {{BASE}} $& $1\nAgent brief:"));
});

const noWork = { inTriage: false, ledger: null, request: null };

test("buildWorkPrompt keeps ticket text verbatim", () => {
  const p = buildWorkPrompt(hostileTicket, [{ from: "person", body: hostile }], "app", { ...noWork, request: hostile });
  assert.ok(p.includes(`Title: ${hostile}`));
  assert.ok(p.includes(`Description:\n${hostile}\n`));
  assert.ok(p.includes(`--- Ann, 2026-12-01T10:00:00.000Z\n${hostile}`));
  assert.ok(p.includes(`--- Person\n${hostile}`));
  assert.ok(p.includes(`REQUEST\n${hostile}\n`));
  const q = buildWorkPrompt({ ...ticket, description: "{{PERSONA}} {{LEDGER}} $&" }, [], "app", noWork);
  assert.ok(q.includes("Description:\n{{PERSONA}} {{LEDGER}} $&\n"));
  assert.equal(q.split(persona).length - 1, 1);
});

test("buildWorkPrompt fills LEDGER, REQUEST and TICKET_STATE", () => {
  const p = buildWorkPrompt(ticket, [], "app", { inTriage: true, ledger: "*Decisions*\n\nL", request: "triage this" });
  assert.ok(p.includes("REQUEST\ntriage this\n"));
  assert.ok(p.includes("TICKET STATE\nTriage\n"));
  assert.ok(p.includes("LEDGER\n*Decisions*\n\nL\n"));
  assert.doesNotMatch(p, /\{\{|undefined/);
  assert.ok(p.indexOf("Do not use Linear") < p.indexOf("\nTICKET\n"));
  for (const s of ["answer", "verdict", "ask", "done"]) assert.ok(p.includes(`"status": "${s}"`), s);
  assert.ok(endsWithResultThenVoice(p));
  assert.ok(p.includes(`VOICE\nWrite every field a person reads in this voice.\n\n${persona}`));
  const q = buildWorkPrompt(ticket, [], "app", noWork);
  assert.ok(q.includes("REQUEST\nNo request in words.\n"));
  assert.ok(q.includes("TICKET STATE\nNot in Triage\n"));
  assert.ok(q.includes("LEDGER\nNo ledger yet.\n"));
});

test("buildWorkPrompt falls back to the latest old brief when no ledger exists", () => {
  assert.ok(buildWorkPrompt(briefed, [], "app", noWork).includes(`LEDGER\n--- 2026-12-01T11:00:00.000Z\n${brief}\n`));
  assert.ok(buildWorkPrompt(briefed, [], "app", { ...noWork, ledger: "*Decisions*" }).includes("LEDGER\n*Decisions*\n"));
  assert.ok(buildWorkPrompt(briefed, [], "other-app", noWork).includes("LEDGER\nNo ledger yet.\n"));
});

test("buildWorkPrompt with a ledger holding open decisions and the request \"Take all my picks\"", () => {
  const ledger = renderLedger([
    { by: "you", open: true, text: "Poll from the job", why: "Nothing new to set up." },
    { by: "me", open: false, text: "Name it watch()", why: "Matches the rest." },
  ], "Restart here: the poll goes in src/watch.ts.");
  const p = buildWorkPrompt(ticket, [{ from: "agent", body: "2 calls are yours." }], "app", { ...noWork, ledger, request: "Take all my picks" });
  assert.ok(p.includes(`LEDGER\n${ledger}\n`));
  assert.ok(p.includes("You decide: Poll from the job") && p.includes("+++ Brief\nRestart here"));
  assert.ok(p.includes("REQUEST\nTake all my picks\n"));
  assert.ok(p.includes("--- Agent\n2 calls are yours."));
  // The rule that gives the reply its meaning is in the instructions, ahead of the data.
  assert.ok(p.indexOf("\"Take all my picks\" accepts") >= 0 && p.indexOf("\"Take all my picks\" accepts") < p.indexOf("\nTICKET\n"));
});

test("buildReplyPrompt keeps the reply verbatim", () => {
  const p = buildReplyPrompt(hostile);
  assert.ok(p.startsWith("The person replied in the session:\n"));
  assert.ok(p.includes(`\n${hostile}\n`));
  assert.ok(p.includes("Continue from where you stopped."));
  assert.ok(buildReplyPrompt("{{REPLY}} $&").includes("\n{{REPLY}} $&\n"));
});

test("buildFixPrompt numbers the findings", () => {
  const p = buildFixPrompt([
    { blocking: true, axis: "brief", where: "src/a.ts:3", text: "Missing 404." },
    { blocking: true, axis: "standards", where: "src/b.ts", text: "{{FINDINGS}} $&" },
  ]);
  assert.ok(p.startsWith("A reviewer found these problems in your work on this branch:\n"));
  assert.ok(p.includes("1. [brief] `src/a.ts:3`: Missing 404.\n2. [standards] `src/b.ts`: {{FINDINGS}} $&\n"));
  assert.ok(p.includes("\"status\": \"done\""));
});

test("buildWorkPrompt states the schema's decision caps", () => {
  const p = buildWorkPrompt(ticket, [], "app", noWork);
  const { text, why } = decisionSchema.shape;
  assert.ok(p.includes(`\`decisions\` holds at most ${DECISIONS_MAX} in all`));
  assert.ok(p.includes(`\`text\` under ${text.maxLength} characters and \`why\` under ${why.maxLength}`));
});

test("buildWorkPrompt: commit before pausing, do what the words ask, and show the design first when asked (I2, I5)", () => {
  const p = buildWorkPrompt(ticket, [], "app", noWork);
  const rules = p.slice(0, p.indexOf("\nTICKET\n"));
  assert.ok(rules.includes("Commit your work before returning `ask`, `answer` or `verdict`; uncommitted changes are discarded."));
  assert.ok(rules.includes("If the person's words ask for something, do that."));
  assert.match(rules, /"show me the design first", "propose before building": think together: return `ask` with the design choices before building\./);
});
