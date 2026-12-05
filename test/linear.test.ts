import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LINEAR_SCOPES, createLinear, getTicket, appUserId, setState, clearDelegate, setDelegate, addEyes,
  leftStartedAfter, pickStates, postComment, updateComment, removeLabel, getChildren, getComment, type Gql,
} from "../src/linear.ts";
import { REPLY_TAKEN, REQUEST_TAKEN } from "../src/voice.ts";
import { SafeError } from "../src/safe-error.ts";
import { postAction, postActivity, addLink, getSession, setPlan, setSummary } from "../src/agent-session.ts";

type Req = { url: string; init: RequestInit };
type Reply = { status?: number; body?: unknown };

// Fake fetch: records requests, replays canned replies in order (the last one repeats).
function fakeFetch(...replies: Reply[]) {
  const reqs: Req[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    reqs.push({ url: String(url), init: init ?? {} });
    const r = replies[Math.min(reqs.length - 1, replies.length - 1)];
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { reqs, fetchFn };
}

const tok = (t = "tok", expires_in = 3600): Reply => ({ body: { access_token: t, expires_in } });
const data = (d: unknown): Reply => ({ body: { data: d } });
const creds = { clientId: "id", clientSecret: "secret" };
const isToken = (r: Req) => r.url === "https://api.linear.app/oauth/token";

// Fake Gql: records calls, returns canned data.
function fakeGql(...results: unknown[]) {
  const calls: { query: string; variables?: object }[] = [];
  const gql: Gql = async <T>(query: string, variables?: object) => {
    calls.push({ query, variables });
    return results[Math.min(calls.length - 1, results.length - 1)] as T;
  };
  return { calls, gql };
}

test("token request uses client_credentials and the shared scopes", async () => {
  const { reqs, fetchFn } = fakeFetch(tok("abc"), data({ viewer: { id: "u" } }));
  await createLinear(creds, fetchFn)("query{viewer{id}}");
  const form = new URLSearchParams(String(reqs[0].init.body));
  assert.equal(reqs[0].url, "https://api.linear.app/oauth/token");
  assert.equal(reqs[0].init.method, "POST");
  assert.equal(form.get("grant_type"), "client_credentials");
  assert.equal(form.get("scope"), LINEAR_SCOPES);
  assert.equal(form.get("client_id"), "id");
  assert.equal(form.get("client_secret"), "secret");
  assert.equal(reqs[1].url, "https://api.linear.app/graphql");
  assert.equal((reqs[1].init.headers as Record<string, string>).Authorization, "Bearer abc");
});

test("the token is cached across calls and shared by concurrent first calls", async () => {
  const { reqs, fetchFn } = fakeFetch(tok(), data({ ok: 1 }));
  const gql = createLinear(creds, fetchFn);
  await Promise.all([gql("query{a}"), gql("query{b}")]);
  await gql("query{c}");
  assert.equal(reqs.filter(isToken).length, 1);
  assert.equal(reqs.length, 4);
});

test("an expired token is fetched again", async () => {
  const { reqs, fetchFn } = fakeFetch(tok("t", 0), data({}), tok("t", 0), data({}));
  const gql = createLinear(creds, fetchFn);
  await gql("query{a}");
  await gql("query{b}");
  assert.equal(reqs.filter(isToken).length, 2);
});

test("HTTP 200 with errors rejects with the first message", () => {
  const { fetchFn } = fakeFetch(tok(), { body: { errors: [{ message: "nope" }, { message: "later" }] } });
  return assert.rejects(createLinear(creds, fetchFn)("query{viewer{id}}"), /nope/);
});

test("a non-2xx response rejects with the status only", async () => {
  const { fetchFn } = fakeFetch(tok("sekret"), { status: 500, body: { leak: "body-text" } });
  await assert.rejects(createLinear(creds, fetchFn)("query{x}"), (e: Error) => {
    assert.match(e.message, /500/);
    assert.doesNotMatch(e.message, /body-text|sekret|secret/);
    return true;
  });
});

test("a failed token request rejects with the status only", async () => {
  const { fetchFn } = fakeFetch({ status: 400, body: { error: "bad-client-secret" } });
  await assert.rejects(createLinear(creds, fetchFn)("query{x}"), (e: Error) => {
    assert.match(e.message, /400/);
    assert.doesNotMatch(e.message, /bad-client-secret/);
    return true;
  });
});

test("401 fetches a new token and retries once", async () => {
  const { reqs, fetchFn } = fakeFetch(tok("old"), { status: 401 }, tok("new"), data({ ok: 1 }));
  const out = await createLinear(creds, fetchFn)<{ ok: number }>("query{x}");
  assert.deepEqual(out, { ok: 1 });
  assert.equal((reqs[3].init.headers as Record<string, string>).Authorization, "Bearer new");
});

test("401 fetches a new token once, then gives up", async () => {
  const { reqs, fetchFn } = fakeFetch(tok(), { status: 401 }, tok(), { status: 401 });
  await assert.rejects(createLinear(creds, fetchFn)("query{x}"), /401/);
  assert.equal(reqs.filter(isToken).length, 2);
  assert.equal(reqs.length, 4);
});

test("pickStates: first started by position, In Review by name", () =>
  assert.deepEqual(pickStates([
    { id: "r", name: "In Review", type: "started", position: 3 },
    { id: "p", name: "Doing", type: "started", position: 2 },
    { id: "t", name: "Todo", type: "unstarted", position: 1 },
  ]), {
    inProgress: { id: "p", name: "Doing", type: "started", position: 2 },
    inReview: { id: "r", name: "In Review", type: "started", position: 3 },
    triaged: { id: "t", name: "Todo", type: "unstarted", position: 1 },
  }));

test("pickStates: triaged picks first backlog by position, falling back to first unstarted", () => {
  assert.equal(pickStates([
    { id: "b2", name: "Icebox", type: "backlog", position: 2 },
    { id: "b1", name: "Backlog", type: "backlog", position: 1 },
    { id: "t1", name: "Todo", type: "unstarted", position: 0 },
  ]).triaged?.id, "b1");
  assert.equal(pickStates([
    { id: "t2", name: "Later", type: "unstarted", position: 2 },
    { id: "t1", name: "Todo", type: "unstarted", position: 1 },
    { id: "p1", name: "In Progress", type: "started", position: 3 },
  ]).triaged?.id, "t1");
  assert.equal(pickStates([{ id: "tr", name: "Triage", type: "triage", position: 0 }]).triaged, undefined);
});

test("pickStates ignores an In Review state that is not started", () => {
  const states = [
    { id: "u", name: "In Review", type: "unstarted", position: 1 },
    { id: "c", name: "in review", type: "completed", position: 2 },
  ];
  assert.equal(pickStates(states).inReview, undefined);
});

test("pickStates without In Review leaves it undefined", () => assert.equal(pickStates([]).inReview, undefined));

test("leftStartedAfter counts anyone's later move from started to unstarted", async () => {
  const move = (createdAt: string) =>
    ({ createdAt, fromState: { type: "started" }, toState: { type: "unstarted" } });
  const since = "2026-12-01T10:00:00.000Z";
  const before = move("2026-12-01T09:00:00.000Z");
  const after = move("2026-12-01T12:00:00.000Z");
  const ask = (...nodes: unknown[]) =>
    leftStartedAfter(fakeGql({ issue: { history: { nodes } } }).gql, "i", since);
  assert.equal(await ask(before), false);
  assert.equal(await ask(before, after), true);
  // other transitions do not count
  assert.equal(await ask({ ...after, toState: { type: "completed" } }), false);
  assert.equal(await ask({ ...after, fromState: null }), false);
  // leaving started for triage or backlog counts, entering started does not
  assert.equal(await ask({ ...after, toState: { type: "backlog" } }), true);
  assert.equal(await ask({ ...after, toState: { type: "triage" } }), true);
  assert.equal(await ask({ ...after, fromState: { type: "backlog" }, toState: { type: "started" } }), false);
});

test("leftStartedAfter counts a later move into In Review: a run finished after the request", async () => {
  const since = "2026-12-01T10:00:00.000Z";
  const toReview = (createdAt: string, name = "In Review") =>
    ({ createdAt, fromState: { type: "started", name: "In Progress" }, toState: { type: "started", name } });
  const ask = (...nodes: unknown[]) =>
    leftStartedAfter(fakeGql({ issue: { history: { nodes } } }).gql, "i", since);
  assert.equal(await ask(toReview("2026-12-01T12:00:00.000Z")), true);
  assert.equal(await ask(toReview("2026-12-01T12:00:00.000Z", "in review")), true);
  assert.equal(await ask(toReview("2026-12-01T09:00:00.000Z")), false);
  // another started state is not the end of a run
  assert.equal(await ask(toReview("2026-12-01T12:00:00.000Z", "QA")), false);
});

const issue = {
  id: "i1", identifier: "ENG-1", title: "T", description: "D", url: "u", branchName: "b",
  delegate: { id: "app" },
  state: { id: "s1", name: "Todo", type: "unstarted", position: 1 },
  team: { states: { nodes: [{ id: "s1", name: "Todo", type: "unstarted", position: 1 }] } },
  labels: { nodes: [{ id: "l1", name: "repo:a/b", parent: null }, { id: "l2", name: "ready", parent: { name: "Role" } }] },
  parent: null,
  inverseRelations: { nodes: [] },
  comments: { nodes: [
    { id: "c1", body: "second", createdAt: "2026-12-01T02:00:00Z", user: { id: "u1", name: "Ann", url: "https://linear.app/u/ann" } },
    { id: "c0", body: "first", createdAt: "2026-12-01T01:00:00Z", user: null },
  ] },
};

test("getTicket maps the issue, flattens label parents and sorts comments oldest first", async () => {
  const { gql, calls } = fakeGql({ issue });
  const t = await getTicket(gql, "i1");
  assert.deepEqual(calls[0].variables, { id: "i1" });
  assert.equal(t.delegateId, "app");
  assert.deepEqual(t.teamStates, issue.team.states.nodes);
  assert.deepEqual(t.labels, [{ id: "l1", name: "repo:a/b", parent: null }, { id: "l2", name: "ready", parent: "Role" }]);
  assert.equal(t.labels[0].id, "l1");
  assert.deepEqual(t.comments, [
    { id: "c0", author: "unknown", authorId: null, authorUrl: null, body: "first", createdAt: "2026-12-01T01:00:00Z" },
    { id: "c1", author: "Ann", authorId: "u1", authorUrl: "https://linear.app/u/ann", body: "second", createdAt: "2026-12-01T02:00:00Z" },
  ]);
});

test("getTicket returns each comment's id", async () => {
  const t = await getTicket(fakeGql({ issue }).gql, "i1");
  assert.equal(t.comments[1].id, "c1");
});

test("getTicket maps urls", async () => {
  const st = (type: string) => ({ type });
  const { gql, calls } = fakeGql({ issue: {
    ...issue,
    parent: { id: "p", identifier: "ABC-9", url: "https://linear.app/t/ABC-9", delegate: null, state: st("started") },
    inverseRelations: { nodes: [
      { type: "blocks", issue: { id: "b1", identifier: "ABC-2", url: "https://linear.app/t/ABC-2", state: st("unstarted") } },
    ] },
  } });
  const t = await getTicket(gql, "i1");
  assert.equal(t.parent?.url, "https://linear.app/t/ABC-9");
  assert.equal(t.blockers[0].url, "https://linear.app/t/ABC-2");
  assert.equal(t.comments[1].authorUrl, "https://linear.app/u/ann");
  assert.equal(t.comments[0].authorUrl, null);
  assert.ok(calls[0].query.includes("user { id name url }"));
});

test("getTicket turns a null description into '' and a null delegate into null", async () => {
  const t = await getTicket(fakeGql({ issue: { ...issue, description: null, delegate: null } }).gql, "i1");
  assert.equal(t.description, "");
  assert.equal(t.delegateId, null);
});

test("getTicket maps the parent and keeps only blocks relations as blockers", async () => {
  const st = (type: string) => ({ type });
  const t = await getTicket(fakeGql({ issue: {
    ...issue,
    parent: { id: "p", identifier: "ABC-9", url: "pu", delegate: { id: "app" }, state: st("started") },
    inverseRelations: { nodes: [
      { type: "blocks", issue: { id: "b1", identifier: "ABC-2", url: "bu", state: st("unstarted") } },
      { type: "related", issue: { id: "r1", identifier: "ABC-3", url: "ru", state: st("unstarted") } },
    ] },
  } }).gql, "i1");
  assert.deepEqual(t.parent, { id: "p", identifier: "ABC-9", url: "pu", delegateId: "app", stateType: "started" });
  assert.deepEqual(t.blockers, [{ id: "b1", identifier: "ABC-2", url: "bu", stateType: "unstarted" }]);
  const none = await getTicket(fakeGql({ issue }).gql, "i1");
  assert.equal(none.parent, null);
  assert.deepEqual(none.blockers, []);
});

test("getChildren maps sub-issues sorted by subIssueSortOrder, a missing one as 0", async () => {
  const state = { id: "s1", name: "Todo", type: "unstarted", position: 1 };
  const node = (id: string, order: number | null, rels: unknown[] = []) => ({
    id, identifier: `ABC-${id}`, url: `u${id}`, title: `T${id}`, branchName: `b${id}`, subIssueSortOrder: order, state,
    team: { states: { nodes: [state] } }, inverseRelations: { nodes: rels },
  });
  const { gql, calls } = fakeGql({ issue: { children: { nodes: [
    node("2", 2),
    node("1", 1, [{ type: "blocks", issue: { id: "b", identifier: "ABC-7", url: "bu", state: { type: "started" } } }]),
    node("0", null),
  ] } } });
  const kids = await getChildren(gql, "p");
  assert.deepEqual(calls[0].variables, { id: "p" });
  assert.deepEqual(kids.map((k) => k.id), ["0", "1", "2"]);
  assert.deepEqual(kids[1], {
    id: "1", identifier: "ABC-1", url: "u1", title: "T1", branchName: "b1", state, teamStates: [state], sortOrder: 1,
    blockers: [{ id: "b", identifier: "ABC-7", url: "bu", stateType: "started" }],
  });
});

test("getChildren maps url", async () => {
  const state = { id: "s1", name: "Todo", type: "unstarted", position: 1 };
  const [kid] = await getChildren(fakeGql({ issue: { children: { nodes: [{
    id: "1", identifier: "ABC-1", url: "ku", title: "T", branchName: "b", subIssueSortOrder: 1, state,
    team: { states: { nodes: [state] } },
    inverseRelations: { nodes: [{ type: "blocks", issue: { id: "b", identifier: "ABC-7", url: "bu", state: { type: "started" } } }] },
  }] } } }).gql, "p");
  assert.equal(kid.url, "ku");
  assert.equal(kid.blockers[0].url, "bu");
});

test("getComment maps the author id, null when there is no user", async () => {
  const a = fakeGql({ comment: { body: "hi", user: { id: "app" } } });
  assert.deepEqual(await getComment(a.gql, "c1"), { body: "hi", authorId: "app" });
  assert.deepEqual(a.calls[0].variables, { id: "c1" });
  assert.deepEqual(await getComment(fakeGql({ comment: { body: "x", user: null } }).gql, "c1"), { body: "x", authorId: null });
});

test("appUserId returns viewer.id", async () =>
  assert.equal(await appUserId(fakeGql({ viewer: { id: "app" } }).gql), "app"));

test("setState and addEyes send the right mutations", async () => {
  const a = fakeGql({ issueUpdate: { success: true } });
  await setState(a.gql, "i1", "s2");
  assert.match(a.calls[0].query, /issueUpdate/);
  assert.deepEqual(a.calls[0].variables, { id: "i1", stateId: "s2" });
  const b = fakeGql({ reactionCreate: { success: true } });
  await addEyes(b.gql, "i1");
  assert.match(b.calls[0].query, /reactionCreate/);
  assert.deepEqual(b.calls[0].variables, { issueId: "i1", emoji: "eyes" });
});

test("clearDelegate sends delegateId null", async () => {
  const { gql, calls } = fakeGql({ issueUpdate: { success: true } });
  await clearDelegate(gql, "i1");
  assert.match(calls[0].query, /issueUpdate\(id: \$id, input: \{ delegateId: \$delegateId \}\)/);
  assert.deepEqual(calls[0].variables, { id: "i1", delegateId: null });
});

test("setDelegate sends the delegate id", async () => {
  const { gql, calls } = fakeGql({ issueUpdate: { success: true } });
  await setDelegate(gql, "i1", "app");
  assert.match(calls[0].query, /issueUpdate\(id: \$id, input: \{ delegateId: \$delegateId \}\)/);
  assert.deepEqual(calls[0].variables, { id: "i1", delegateId: "app" });
  await assert.rejects(setDelegate(fakeGql({ issueUpdate: { success: false } }).gql, "i", "app"), (e) => e instanceof SafeError);
});

test("postComment sends commentCreate with the body verbatim", async () => {
  const { gql, calls } = fakeGql({ commentCreate: { success: true, comment: { id: "c1" } } });
  assert.equal(await postComment(gql, "i1", "Hi **there**\n- x"), "c1");
  assert.match(calls[0].query, /commentCreate/);
  assert.deepEqual(calls[0].variables, { issueId: "i1", body: "Hi **there**\n- x" });
  await assert.rejects(postComment(fakeGql({ commentCreate: { success: false } }).gql, "i", "b"), SafeError);
});

test("updateComment sends commentUpdate with the id and body", async () => {
  const { gql, calls } = fakeGql({ commentUpdate: { success: true } });
  await updateComment(gql, "c1", "new");
  assert.match(calls[0].query, /commentUpdate/);
  assert.deepEqual(calls[0].variables, { id: "c1", input: { body: "new" } });
  await assert.rejects(updateComment(fakeGql({ commentUpdate: { success: false } }).gql, "c1", "b"), SafeError);
});

test("removeLabel sends issueRemoveLabel and throws SafeError on failure", async () => {
  const ok = fakeGql({ issueRemoveLabel: { success: true } });
  await removeLabel(ok.gql, "i1", "l1");
  assert.match(ok.calls[0].query, /issueRemoveLabel/);
  assert.deepEqual(ok.calls[0].variables, { id: "i1", labelId: "l1" });

  const fail = fakeGql({ issueRemoveLabel: { success: false } });
  await assert.rejects(removeLabel(fail.gql, "i1", "l1"), SafeError);
});

test("success:false rejects", async () => {
  await assert.rejects(clearDelegate(fakeGql({ issueUpdate: { success: false } }).gql, "i"));
  await assert.rejects(setState(fakeGql({ issueUpdate: { success: false } }).gql, "i", "s"));
  await assert.rejects(addEyes(fakeGql({ reactionCreate: { success: false } }).gql, "i"));
  await assert.rejects(postActivity(fakeGql({ agentActivityCreate: { success: false } }).gql, "s", { type: "thought", body: "b" }));
  await assert.rejects(addLink(fakeGql({ agentSessionUpdate: { success: false } }).gql, "s", "l", "u"));
});

test("postActivity sends the content and ephemeral flag", async () => {
  const { gql, calls } = fakeGql({ agentActivityCreate: { success: true } });
  await postActivity(gql, "sess", { type: "thought", body: "hi", ephemeral: true });
  assert.match(calls[0].query, /agentActivityCreate/);
  assert.deepEqual(calls[0].variables, { input: { agentSessionId: "sess", content: { type: "thought", body: "hi" }, ephemeral: true } });
});

test("postActivity with options sends the select signal", async () => {
  const { gql, calls } = fakeGql({ agentActivityCreate: { success: true } });
  const options = [{ label: "Take all my picks", value: "Take all my picks" }];
  await postActivity(gql, "sess", { type: "elicitation", body: "Which?", options });
  assert.deepEqual(calls[0].variables, {
    input: { agentSessionId: "sess", content: { type: "elicitation", body: "Which?" }, ephemeral: undefined, signal: "select", signalMetadata: { options } },
  });
});

test("postAction sends an action activity, ephemeral when asked", async () => {
  const { gql, calls } = fakeGql({ agentActivityCreate: { success: true } });
  await postAction(gql, "sess", { action: "Reading", parameter: "src/a.ts", ephemeral: true });
  assert.deepEqual(calls[0].variables, {
    input: { agentSessionId: "sess", content: { type: "action", action: "Reading", parameter: "src/a.ts" }, ephemeral: true },
  });
});

test("postAction carries a result when given one, as a finished row", async () => {
  const { gql, calls } = fakeGql({ agentActivityCreate: { success: true } });
  await postAction(gql, "sess", { action: "Ran", parameter: "npm test", result: "41 passed" });
  assert.deepEqual(calls[0].variables, {
    input: { agentSessionId: "sess", content: { type: "action", action: "Ran", parameter: "npm test", result: "41 passed" }, ephemeral: undefined },
  });
});

test("setPlan sends the whole checklist and setSummary the title", async () => {
  const { gql, calls } = fakeGql({ agentSessionUpdate: { success: true } });
  const plan = [{ content: "Triage", status: "completed" as const }, { content: "Implement", status: "inProgress" as const }];
  await setPlan(gql, "sess", plan);
  await setSummary(gql, "sess", "Add it");
  assert.match(calls[0].query, /agentSessionUpdate/);
  assert.deepEqual(calls[0].variables, { id: "sess", input: { plan } });
  assert.deepEqual(calls[1].variables, { id: "sess", input: { summary: "Add it" } });
  await assert.rejects(setPlan(fakeGql({ agentSessionUpdate: { success: false } }).gql, "s", plan));
});

test("setPlan clears the checklist with null: Linear rejects an empty plan", async () => {
  const { gql, calls } = fakeGql({ agentSessionUpdate: { success: true } });
  await setPlan(gql, "sess", []);
  assert.deepEqual(calls[0].variables, { id: "sess", input: { plan: null } });
});

test("addLink sends addedExternalUrls", async () => {
  const { gql, calls } = fakeGql({ agentSessionUpdate: { success: true } });
  await addLink(gql, "sess", "PR", "https://x/pr/1");
  assert.match(calls[0].query, /agentSessionUpdate/);
  assert.deepEqual(calls[0].variables, { id: "sess", input: { addedExternalUrls: [{ label: "PR", url: "https://x/pr/1" }] } });
});

const act = (createdAt: string, __typename: string, body?: string, signal?: string) =>
  ({ createdAt, signal: signal ?? null, content: body === undefined ? { __typename } : { __typename, body } });
const session = (nodes: unknown[], dismissedAt?: string | null) =>
  ({ agentSession: { dismissedAt, activities: { nodes } } });

test("getSession maps messages oldest first and skips thoughts and actions", async () => {
  // Linear returns newest first
  const s = await getSession(fakeGql(session([
    act("2026-12-01T04:00:00Z", "AgentActivityErrorContent", "boom"),
    act("2026-12-01T03:00:00Z", "AgentActivityActionContent"),
    act("2026-12-01T02:00:00Z", "AgentActivityThoughtContent", "hmm"),
    act("2026-12-01T01:30:00Z", "AgentActivityElicitationContent", "which?"),
    act("2026-12-01T01:20:00Z", "AgentActivityResponseContent", "done"),
    act("2026-12-01T01:00:00Z", "AgentActivityPromptContent", "please"),
  ])).gql, "sess");
  assert.deepEqual(s.messages, [
    { from: "person", body: "please", at: "2026-12-01T01:00:00Z" },
    { from: "agent", body: "done", at: "2026-12-01T01:20:00Z" },
    { from: "agent", body: "which?", at: "2026-12-01T01:30:00Z" },
    { from: "agent", body: "boom", at: "2026-12-01T04:00:00Z" },
  ]);
  assert.equal(s.stopRequestedAt, null);
  assert.equal(s.dismissedAt, null);
});

test("getSession gives each message its time and lists REPLY_TAKEN and REQUEST_TAKEN thoughts as taken", async () => {
  const s = await getSession(fakeGql(session([
    act("2026-12-01T03:00:00Z", "AgentActivityThoughtContent", REQUEST_TAKEN),
    act("2026-12-01T02:00:00Z", "AgentActivityThoughtContent", "hmm"),
    act("2026-12-01T01:30:00Z", "AgentActivityThoughtContent", REPLY_TAKEN),
    act("2026-12-01T01:00:00Z", "AgentActivityPromptContent", "please"),
  ])).gql, "sess");
  assert.deepEqual(s.taken, ["2026-12-01T01:30:00Z", "2026-12-01T03:00:00Z"]);
  assert.equal(s.messages.length, 1);
  assert.equal(s.messages[0].at, "2026-12-01T01:00:00Z");
});

test("getSession reports the newest stop and leaves stop prompts out of messages", async () => {
  const s = await getSession(fakeGql(session([
    act("2026-12-01T05:00:00Z", "AgentActivityPromptContent", "Stop", "stop"),
    act("2026-12-01T03:00:00Z", "AgentActivityPromptContent", "older stop", "stop"),
    act("2026-12-01T01:00:00Z", "AgentActivityPromptContent", "go"),
  ])).gql, "sess");
  assert.equal(s.stopRequestedAt, "2026-12-01T05:00:00Z");
  assert.deepEqual(s.messages, [{ from: "person", body: "go", at: "2026-12-01T01:00:00Z" }]);
});

test("getSession takes a person's mention comment as the first person message", async () => {
  const withComment = (comment: unknown) => ({
    viewer: { id: "app" },
    agentSession: { ...session([
      act("2026-12-01T02:00:00Z", "AgentActivityPromptContent", "and tests"),
      act("2026-12-01T01:30:00Z", "AgentActivityResponseContent", "on it"),
    ]).agentSession, comment },
  });
  const { gql, calls } = fakeGql(withComment({ id: "c", body: "@Hopper triage this", createdAt: "2026-12-01T01:00:00Z", user: { id: "amy" } }));
  const s = await getSession(gql, "sess");
  assert.match(calls[0].query, /comment \{ id body createdAt user \{ id \} \}/);
  assert.deepEqual(s.messages, [
    { from: "person", body: "@Hopper triage this", at: "2026-12-01T01:00:00Z" },
    { from: "agent", body: "on it", at: "2026-12-01T01:30:00Z" },
    { from: "person", body: "and tests", at: "2026-12-01T02:00:00Z" },
  ]);
  // The thread root Linear writes for a delegation, the app's own comment, a comment with no user, or none at all.
  for (const comment of [
    { id: "c", body: "This thread is for an agent session with Hopper.", createdAt: "2026-12-01T01:00:00Z", user: { id: "amy" } },
    { id: "c", body: "Mine", createdAt: "2026-12-01T01:00:00Z", user: { id: "app" } },
    { id: "c", body: "Nobody's", createdAt: "2026-12-01T01:00:00Z", user: null },
    null,
  ]) {
    const t = await getSession(fakeGql(withComment(comment)).gql, "sess");
    assert.deepEqual(t.messages.map((m) => m.body), ["on it", "and tests"]);
  }
});

test("getSession reports when it was dismissed, null or missing as null", async () => {
  const s = await getSession(fakeGql(session([], "2026-12-01T00:00:00Z")).gql, "sess");
  assert.equal(s.dismissedAt, "2026-12-01T00:00:00Z");
  assert.equal((await getSession(fakeGql(session([], null)).gql, "sess")).dismissedAt, null);
  assert.equal((await getSession(fakeGql(session([])).gql, "sess")).dismissedAt, null);
});

test("only this code's own status-only errors are SafeErrors; GraphQL messages are not", async () => {
  await assert.rejects(createLinear(creds, fakeFetch(tok(), { status: 500 }).fetchFn)("query{x}"), (e) => e instanceof SafeError);
  await assert.rejects(createLinear(creds, fakeFetch({ status: 401 }).fetchFn)("query{x}"), (e) => e instanceof SafeError);
  await assert.rejects(setState(fakeGql({ issueUpdate: { success: false } }).gql, "i", "s"), (e) => e instanceof SafeError);
  await assert.rejects(createLinear(creds, fakeFetch(tok(), { body: { errors: [{ message: "nope" }] } }).fetchFn)("query{x}"),
    (e) => e instanceof Error && !(e instanceof SafeError));
});

// Fake fetch for uploads: the token request, then each canned upload response in order.
function uploadFetch(...responses: (() => Response)[]) {
  const reqs: Req[] = [];
  let n = 0;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    reqs.push({ url: String(url), init: init ?? {} });
    if (String(url) === "https://api.linear.app/oauth/token") return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
    return responses[Math.min(n++, responses.length - 1)]();
  }) as typeof fetch;
  return { reqs, fetchFn };
}
const UPLOAD = "https://uploads.linear.app/933d1dba-10c1-4888-ad93-7e8db8f7a44f/cd861ec9-4412-448f-8495-353e2a3bf411/982b3459-9bd8-4716-bc8d-61882a42d7e2";
const png = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });

test("upload fetches a Linear upload with the app's token and names its type", async () => {
  const { reqs, fetchFn } = uploadFetch(png);
  const file = await createLinear(creds, fetchFn).upload(UPLOAD);
  assert.deepEqual(file, { bytes: new Uint8Array([137, 80, 78, 71]), ext: "png" });
  const req = reqs.find((r) => r.url === UPLOAD)!;
  assert.equal((req.init.headers as Record<string, string>).Authorization, "Bearer tok");
  assert.equal(req.init.redirect, "manual");
});

test("upload never sends the token to another host", async () => {
  for (const url of ["https://evil.example/x", "http://uploads.linear.app/x", "https://uploads.linear.app.evil.example/x",
    "https://user@uploads.linear.app/x", "https://uploads.linear.app:8443/x", "not a url"]) {
    const { reqs, fetchFn } = uploadFetch(png);
    await assert.rejects(createLinear(creds, fetchFn).upload(url), SafeError);
    assert.deepEqual(reqs, [], url);
  }
});

test("upload follows one redirect to https without the token", async () => {
  const { reqs, fetchFn } = uploadFetch(
    () => new Response(null, { status: 302, headers: { location: "https://storage.example/signed?x=1" } }), png);
  assert.equal((await createLinear(creds, fetchFn).upload(UPLOAD)).ext, "png");
  const hop = reqs.find((r) => r.url === "https://storage.example/signed?x=1")!;
  assert.equal((hop.init.headers as Record<string, string> | undefined)?.Authorization, undefined);
  assert.equal(hop.init.redirect, "error");
});

test("upload rejects with the status only, and refuses an unknown type or a large file", async () => {
  const fail = uploadFetch(() => new Response("secret-body", { status: 401 }));
  await assert.rejects(createLinear(creds, fail.fetchFn).upload(UPLOAD), (e: Error) =>
    e instanceof SafeError && /401/.test(e.message) && !/secret-body/.test(e.message));
  const html = uploadFetch(() => new Response("<html>", { headers: { "content-type": "text/html" } }));
  await assert.rejects(createLinear(creds, html.fetchFn).upload(UPLOAD), SafeError);
  const big = uploadFetch(() => new Response(new Uint8Array(10_000_001), { headers: { "content-type": "image/jpeg" } }));
  await assert.rejects(createLinear(creds, big.fetchFn).upload(UPLOAD), SafeError);
  const plain = uploadFetch(() => new Response(new Uint8Array(1), { status: 302, headers: { location: "http://storage.example/x" } }));
  await assert.rejects(createLinear(creds, plain.fetchFn).upload(UPLOAD), SafeError);
});
