import { test } from "node:test";
import assert from "node:assert/strict";
import { isTriagedReady, latestBrief, latestProposalOrBrief, TRIAGE_BRANCH, TRIAGE_HEADER, triage, triageComment, triageSchema, type TriageResult } from "../../src/stations/triage.ts";
import type { Ticket } from "../../src/linear.ts";
import type { AgentInput, GitDeps, Kit, Linear } from "../../src/foreman.ts";
import { TRIAGE_WONTFIX_HEAD } from "../../src/voice.ts";

const results: TriageResult[] = [
  { status: "ready", brief: "## Agent Brief\nDo it." },
  { status: "needs-info", notes: "## Triage Notes\nWhat?", questions: "Which db?" },
  { status: "human", brief: "## Agent Brief\nDo it by hand.", reason: "Needs production access." },
  { status: "wontfix", why: "already-implemented", explanation: "The export command does this." },
  { status: "wontfix", why: "rejected", explanation: "Intended behavior." },
  { status: "wontfix", why: "cannot-reproduce", explanation: "Ran the export with the given CSV; it completed." },
];

test("triageSchema accepts each status", () => {
  for (const r of results) assert.deepEqual(triageSchema.parse(r), r);
});

test("triageSchema rejects empty strings, unknown statuses and unknown wontfix reasons", () => {
  assert.equal(triageSchema.safeParse({ status: "ready", brief: "" }).success, false);
  assert.equal(triageSchema.safeParse({ status: "done", brief: "x" }).success, false);
  assert.equal(triageSchema.safeParse({ status: "wontfix", why: "lazy", explanation: "x" }).success, false);
});

test("triageComment starts with the disclaimer and carries the right text", () => {
  for (const r of results) assert.ok(triageComment(r).startsWith(TRIAGE_HEADER + "\n\n"));
  assert.equal(triageComment(results[0]), `${TRIAGE_HEADER}\n\n## Agent Brief\n\nDo it.`);
  assert.equal(triageComment(results[1]), `${TRIAGE_HEADER}\n\n## Triage Notes\nWhat?`);
  assert.equal(triageComment(results[2]),
    `${TRIAGE_HEADER}\n\n## Human Brief\n\nDo it by hand.\n\n**Why this needs a person:** Needs production access.`);
  const head = TRIAGE_WONTFIX_HEAD;
  assert.equal(triageComment(results[3]), `${TRIAGE_HEADER}\n\n${head["already-implemented"]}\n\nThe export command does this.`);
  assert.equal(triageComment(results[4]), `${TRIAGE_HEADER}\n\n${head.rejected}\n\nIntended behavior.`);
  assert.equal(triageComment(results[5]),
    `${TRIAGE_HEADER}\n\n${head["cannot-reproduce"]}\n\nRan the export with the given CSV; it completed.`);
});

test("triageComment adds the Agent Brief or Human Brief heading to a brief that lacks it", () => {
  assert.equal(triageComment({ status: "ready", brief: "  \nDo it." }), `${TRIAGE_HEADER}\n\n## Agent Brief\n\nDo it.`);
  assert.equal(triageComment({ status: "human", brief: "Do it by hand.", reason: "Needs access." }),
    `${TRIAGE_HEADER}\n\n## Human Brief\n\nDo it by hand.\n\n**Why this needs a person:** Needs access.`);
  assert.equal(triageComment({ status: "ready", brief: "\n## Agent Brief\nDo it." }), `${TRIAGE_HEADER}\n\n## Agent Brief\n\nDo it.`);
  const c = [comment("app", triageComment({ status: "ready", brief: "Do it." }), "2026-12-01T10:00:00.000Z")];
  assert.ok(latestBrief(c, "app"));
});

test("triageSchema accepts propose and rejects empty proposal", () => {
  const p: TriageResult = { status: "propose", brief: "## Design Proposal\nDo it.", proposal: "Use X over Y." };
  assert.deepEqual(triageSchema.parse(p), p);
  assert.equal(triageSchema.safeParse({ status: "propose", brief: "x", proposal: "" }).success, false);
});

test("triageComment uses distinct headings for ready, propose and human", () => {
  assert.ok(triageComment({ status: "ready", brief: "Body" }).startsWith(`${TRIAGE_HEADER}\n\n## Agent Brief\n`));
  assert.ok(triageComment({ status: "propose", brief: "## Agent Brief\nBody", proposal: "P" }).startsWith(`${TRIAGE_HEADER}\n\n## Design Proposal\n`));
  const h = triageComment({ status: "human", brief: "## Agent Brief\nBody", reason: "Needs AWS" });
  assert.ok(h.startsWith(`${TRIAGE_HEADER}\n\n## Human Brief\n`));
  assert.match(h, /\*\*Why this needs a person:\*\* Needs AWS/);
});

test("isTriagedReady reflects only the newest app triage comment", () => {
  const c = (authorId: string | null, body: string, createdAt: string) => ({ id: "c1", author: "x", authorId, authorUrl: null, body, createdAt });
  const ready = `${TRIAGE_HEADER}\n\n## Agent Brief\nOk`;
  const proposal = `${TRIAGE_HEADER}\n\n## Design Proposal\nMaybe`;
  const human = `${TRIAGE_HEADER}\n\n## Human Brief\nManual`;
  assert.equal(isTriagedReady([], "app"), false);
  assert.equal(isTriagedReady([c("u1", ready, "2026-12-01T10:00:00.000Z")], "app"), false);
  assert.equal(isTriagedReady([c("app", proposal, "2026-12-01T10:00:00.000Z")], "app"), false);
  assert.equal(isTriagedReady([c("app", human, "2026-12-01T10:00:00.000Z")], "app"), false);
  assert.equal(isTriagedReady([c("app", ready, "2026-12-01T10:00:00.000Z")], "app"), true);
  // A newer proposal supersedes an older ready brief; a non-triage app comment does not.
  assert.equal(isTriagedReady([
    c("app", ready, "2026-12-01T10:00:00.000Z"),
    c("app", "*Built*\n\nDone.", "2026-12-01T10:30:00.000Z"),
  ], "app"), true);
  assert.equal(isTriagedReady([
    c("app", ready, "2026-12-01T10:00:00.000Z"),
    c("app", proposal, "2026-12-01T11:00:00.000Z"),
  ], "app"), false);
  assert.equal(isTriagedReady([
    c("app", proposal, "2026-12-01T10:00:00.000Z"),
    c("app", ready, "2026-12-01T11:00:00.000Z"),
  ], "app"), true);
});

test("latestProposalOrBrief returns newest Agent Brief or Design Proposal by app", () => {
  const c = (authorId: string | null, body: string, createdAt: string) => ({ id: "c1", author: "x", authorId, authorUrl: null, body, createdAt });
  const proposal = `${TRIAGE_HEADER}\n\n## Design Proposal\nV1`;
  const brief = `${TRIAGE_HEADER}\n\n## Agent Brief\nV2`;
  assert.equal(latestProposalOrBrief([c("app", proposal, "2026-12-01T10:00:00.000Z")], "app")?.body, proposal);
  assert.equal(latestProposalOrBrief([
    c("app", proposal, "2026-12-01T10:00:00.000Z"),
    c("app", brief, "2026-12-01T11:00:00.000Z"),
  ], "app")?.body, brief);
});

const comment = (authorId: string | null, body: string, createdAt: string) => ({ id: "c1", author: "x", authorId, authorUrl: null, body, createdAt });

const brief = (text: string) => `${TRIAGE_HEADER}\n\n## Agent Brief\n${text}`;

test("latestBrief returns the newest app comment with an Agent Brief", () => {
  const comments = [
    comment("app", brief("old"), "2026-12-01T10:00:00.000Z"),
    comment("app", "Triaged; implementing.", "2026-12-01T10:30:00.000Z"),
    comment("app", brief("new"), "2026-12-01T11:00:00.000Z"),
    comment("u1", brief("from a person"), "2026-12-01T12:00:00.000Z"),
    comment(null, brief("unknown author"), "2026-12-01T13:00:00.000Z"),
  ];
  assert.deepEqual(latestBrief(comments, "app"), { body: brief("new"), createdAt: "2026-12-01T11:00:00.000Z" });
});

test("latestBrief ignores a newer app comment that mentions the heading without starting with it", () => {
  const comments = [
    comment("app", brief("real"), "2026-12-01T10:00:00.000Z"),
    comment("app", `${TRIAGE_HEADER}\n\n## Triage Notes\n- the old ## Agent Brief was wrong`, "2026-12-01T11:00:00.000Z"),
    comment("app", "## Agent Brief\nno disclaimer", "2026-12-01T12:00:00.000Z"),
  ];
  assert.deepEqual(latestBrief(comments, "app"), { body: brief("real"), createdAt: "2026-12-01T10:00:00.000Z" });
});

test("latestBrief returns null without an app brief", () => {
  assert.equal(latestBrief([], "app"), null);
  assert.equal(latestBrief([comment("u1", brief("x"), "2026-12-01T10:00:00.000Z")], "app"), null);
  assert.equal(latestBrief([comment("app", "Triaged; implementing.", "2026-12-01T10:00:00.000Z")], "app"), null);
});

const state = { id: "s1", name: "Todo", type: "unstarted", position: 0 };
const makeTicket = (labels: Ticket["labels"] = []): Ticket => ({
  id: "i1", identifier: "ENG-1", title: "Add feature", description: "Details", url: "https://linear.app/x/ENG-1",
  branchName: "eng-1-add-feature", delegateId: "app", parent: null, blockers: [], state, teamStates: [state], labels, comments: [],
});

const makeHarness = (result: TriageResult, overrides: Partial<Linear> = {}) => {
  const calls: { method: string; args: unknown[] }[] = [];
  const logs: string[] = [];
  const prompts: string[] = [];
  const freshTicket = makeTicket();
  const linear = {
    postComment: async (issueId: string, body: string) => { calls.push({ method: "postComment", args: [issueId, body] }); return "c1"; },
    removeLabel: async (issueId: string, labelId: string) => { calls.push({ method: "removeLabel", args: [issueId, labelId] }); },
    getTicket: async (issueId: string) => { calls.push({ method: "getTicket", args: [issueId] }); return freshTicket; },
    ...overrides,
  } as unknown as Linear;
  const prepared: unknown[][] = [];
  const git = {
    prepareBranch: async (...args: unknown[]) => { prepared.push(args); return "factory-triage"; },
  } as unknown as GitDeps;
  const kit: Kit = {
    me: "app",
    messages: [],
    log: (step: string) => { logs.push(step); },
    watch: async <T>(_branch: string, prompt: string, _limitMs: number, agent: (a: never) => Promise<T>) => {
      prompts.push(prompt);
      return agent(undefined as never);
    },
  };
  const runTriage = async (_a: AgentInput): Promise<TriageResult> => result;
  return { calls, logs, prompts, prepared, freshTicket, kit, deps: { git, linear, runTriage } };
};

test("triage cuts its branch from the given base", async () => {
  const { prepared, kit, deps } = makeHarness({ status: "ready", brief: "## Agent Brief\nDo the work." });
  await triage(makeTicket(), kit, deps, { base: "spec-branch" });
  assert.deepEqual(prepared, [[{ branch: TRIAGE_BRANCH, continueFrom: false, openPr: null }, "spec-branch"]]);
});

test("triage without a base cuts its branch from the default branch", async () => {
  const { prepared, kit, deps } = makeHarness({ status: "ready", brief: "## Agent Brief\nDo the work." });
  await triage(makeTicket(), kit, deps);
  assert.deepEqual(prepared, [[{ branch: TRIAGE_BRANCH, continueFrom: false, openPr: null }, undefined]]);
});

test("triage: a ready result on a ticket labelled design stays ready and removes no label", async () => {
  const { calls, kit, deps } = makeHarness({ status: "ready", brief: "## Agent Brief\n\n**Summary:** Add caching layer\n\nDetails." });
  const out = await triage(makeTicket([{ id: "l1", name: "design", parent: null }]), kit, deps);
  assert.equal((out as Ticket).id, "i1");
  assert.equal(calls.some((c) => c.method === "removeLabel"), false);
});

test("triage wontfix cannot-reproduce posts its comment and returns a wontfix outcome carrying the reason", async () => {
  const { calls, kit, deps } = makeHarness({ status: "wontfix", why: "cannot-reproduce", explanation: "Tried it; works." });
  const out = await triage(makeTicket(), kit, deps);
  assert.deepEqual(out, { kind: "wontfix", why: "cannot-reproduce", explanation: "Tried it; works." });
  const posted = calls.find((c) => c.method === "postComment");
  assert.equal(posted?.args[1], `${TRIAGE_HEADER}\n\n${TRIAGE_WONTFIX_HEAD["cannot-reproduce"]}\n\nTried it; works.`);
});

test("triage ready posts Agent Brief and re-reads getTicket", async () => {
  const { calls, freshTicket, kit, deps } = makeHarness({
    status: "ready",
    brief: "## Agent Brief\nDo the work.",
  });
  const ticket = makeTicket();
  const out = await triage(ticket, kit, deps);
  assert.equal(out, freshTicket);
  const posted = calls.find((c) => c.method === "postComment");
  assert.ok(posted);
  assert.ok((posted.args[1] as string).startsWith(`${TRIAGE_HEADER}\n\n## Agent Brief\n\n`));
  assert.deepEqual(calls.filter((c) => c.method === "getTicket"), [{ method: "getTicket", args: ["i1"] }]);
});

test("triage forwards the spec and wave notes into its prompt; without them it says so", async () => {
  const withExtra = makeHarness({ status: "ready", brief: "## Agent Brief\nDo the work." });
  await triage(makeTicket(), withExtra.kit, withExtra.deps, {
    extra: { spec: { identifier: "ENG-0", title: "The spec", description: "Build it all." }, notes: "Call it blockedOn." },
  });
  assert.ok(withExtra.prompts[0].includes("SPEC\nIdentifier: ENG-0\nTitle: The spec\n\nDescription:\nBuild it all.\n"));
  assert.ok(withExtra.prompts[0].includes("WAVE NOTES\nCall it blockedOn.\n"));

  const without = makeHarness({ status: "ready", brief: "## Agent Brief\nDo the work." });
  await triage(makeTicket(), without.kit, without.deps);
  assert.ok(without.prompts[0].includes("SPEC\nNo spec.\n"));
  assert.ok(without.prompts[0].includes("WAVE NOTES\nNo wave notes.\n"));
});

const OLD = "> *This was generated by AI during triage.*";

test("triageComment starts with *Triage note*", () => {
  assert.equal(TRIAGE_HEADER, "*Triage note*");
  for (const r of [
    { status: "ready", brief: "B" }, { status: "propose", brief: "B", proposal: "P" }, { status: "needs-info", questions: ["q"], notes: "N" },
    { status: "human", brief: "B", reason: "R" }, { status: "wontfix", why: "rejected", explanation: "E" },
  ] as TriageResult[]) assert.ok(triageComment(r).startsWith("*Triage note*\n\n"));
});

test("isTriagedReady accepts a brief under either header, but only from the app", () => {
  const at = "2026-12-01T10:00:00.000Z";
  assert.equal(isTriagedReady([comment("app", `${OLD}\n\n## Agent Brief\nOk`, at)], "app"), true);
  assert.equal(isTriagedReady([comment("app", `*Triage note*\n\n## Agent Brief\nOk`, at)], "app"), true);
  assert.equal(isTriagedReady([comment("u1", `*Triage note*\n\n## Agent Brief\nOk`, at)], "app"), false);
});

test("latestBrief and latestProposalOrBrief find old- and new-header comments, newest of a mixed pair", () => {
  const oldBrief = `${OLD}\n\n## Agent Brief\nV1`;
  const newBrief = `*Triage note*\n\n## Agent Brief\nV2`;
  const oldProposal = `${OLD}\n\n## Design Proposal\nP1`;
  const newProposal = `*Triage note*\n\n## Design Proposal\nP2`;
  const t1 = "2026-12-01T10:00:00.000Z", t2 = "2026-12-01T11:00:00.000Z";
  assert.equal(latestBrief([comment("app", oldBrief, t1)], "app")?.body, oldBrief);
  assert.equal(latestBrief([comment("app", oldBrief, t1), comment("app", newBrief, t2)], "app")?.body, newBrief);
  assert.equal(latestBrief([comment("app", newBrief, t1), comment("app", oldBrief, t2)], "app")?.body, oldBrief);
  assert.equal(latestProposalOrBrief([comment("app", oldProposal, t1)], "app")?.body, oldProposal);
  assert.equal(latestProposalOrBrief([comment("app", oldProposal, t1), comment("app", newProposal, t2)], "app")?.body, newProposal);
  assert.equal(latestProposalOrBrief([comment("app", newBrief, t1), comment("app", oldProposal, t2)], "app")?.body, oldProposal);
});
