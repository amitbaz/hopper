import { test, mock } from "node:test";
import assert from "node:assert/strict";
import worker, { withTimeout, type Env } from "../src/worker.ts";
import { createLinear, type Gql } from "../src/linear.ts";
import type { DispatchPayload } from "../src/github-app.ts";
import { SafeError } from "../src/safe-error.ts";
import { DISPATCH_FAILED, MISSING, NOT_A_TICKET, appNotInstalled, cantStartYet, dispatched } from "../src/voice.ts";
import { sign } from "./sign.ts";

const NOW = 1_800_000_000_000;
const SECRET = "whsec";
const env: Env = {
  LINEAR_WEBHOOK_SECRET: SECRET, LINEAR_CLIENT_ID: "id", LINEAR_CLIENT_SECRET: "cs",
  FACTORY_APP_ID: "1", FACTORY_APP_PRIVATE_KEY: "unused",
};
const CREATED_AT = "2026-12-01T10:00:00.000Z";
const event = (over: Record<string, unknown> = {}) => ({
  type: "AgentSessionEvent", action: "created",
  agentSession: { id: "sess", issueId: "iss", status: "pending" },
  appUserId: "app", createdAt: CREATED_AT, webhookTimestamp: NOW, ...over,
});

const issue = (over: Record<string, unknown> = {}) => ({
  id: "iss", identifier: "ENG-1", title: "t", description: "d", url: "u", branchName: "b",
  delegate: { id: "app" }, parent: null, inverseRelations: { nodes: [] },
  state: { id: "s1", name: "Todo", type: "unstarted", position: 0 },
  team: { states: { nodes: [] } },
  labels: { nodes: [{ name: "repo:acme/app", parent: null }] },
  comments: { nodes: [] },
  ...over,
});

type Activity = { type: string; body: string; ephemeral?: boolean };
function setup(opts: {
  issue?: Record<string, unknown>; ticketThrows?: boolean; postThrows?: boolean; delegateThrows?: boolean;
  dispatch?: () => Promise<"sent" | "not-installed">;
} = {}) {
  const activities: Activity[] = [];
  const dispatches: { repo: string; payload: DispatchPayload }[] = [];
  const delegated: unknown[] = [];
  const order: string[] = [];
  let gqlCalls = 0;
  const gql: Gql = async <T>(query: string, variables?: object) => {
    gqlCalls++;
    if (query.includes("agentActivityCreate")) {
      if (opts.postThrows) throw new Error("post failed");
      const input = (variables as { input: { agentSessionId: string; content: Activity; ephemeral?: boolean } }).input;
      assert.equal(input.agentSessionId, "sess");
      activities.push(input.ephemeral === undefined ? input.content : { ...input.content, ephemeral: input.ephemeral });
      return { agentActivityCreate: { success: true } } as T;
    }
    if (query.includes("issueUpdate")) {
      if (opts.delegateThrows) throw new Error("delegate DELEGATE-SECRET-TEXT");
      delegated.push(variables);
      order.push("delegate");
      return { issueUpdate: { success: true } } as T;
    }
    if (opts.ticketThrows) throw new Error("ticket TOP-SECRET-TEXT");
    return { issue: issue(opts.issue) } as T;
  };
  const github = {
    async dispatch(repo: string, payload: DispatchPayload) {
      dispatches.push({ repo, payload });
      order.push("dispatch");
      return opts.dispatch ? opts.dispatch() : "sent" as const;
    },
  };
  const deps = { gql, github, now: () => NOW };
  return { activities, dispatches, delegated, order, deps, gqlCalls: () => gqlCalls };
}

async function post(body: unknown, deps: ReturnType<typeof setup>["deps"], signature?: string | null) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const headers = new Headers();
  const sig = signature === undefined ? await sign(raw, SECRET) : signature;
  if (sig !== null) headers.set("Linear-Signature", sig);
  return worker.fetch(new Request("https://w.example/", { method: "POST", headers, body: raw }), env, deps);
}

test.beforeEach(() => mock.method(console, "error", () => {}));
test.afterEach(() => mock.restoreAll());

test("a bad signature is 401 and nothing is called", async () => {
  const s = setup();
  assert.equal((await post(event(), s.deps, "00".repeat(32))).status, 401);
  assert.equal((await post(event(), s.deps, null)).status, 401);
  assert.equal(s.gqlCalls(), 0);
  assert.equal(s.dispatches.length, 0);
});

test("GET is 405", async () => {
  const s = setup();
  const res = await worker.fetch(new Request("https://w.example/"), env, s.deps);
  assert.equal(res.status, 405);
});

test("a signed body that is not JSON is ignored with 200", async () => {
  const s = setup();
  assert.equal((await post("not json", s.deps)).status, 200);
  assert.equal(s.gqlCalls(), 0);
});

test("an event of another type is ignored with 200", async () => {
  const s = setup();
  assert.equal((await post(event({ type: "Issue" }), s.deps)).status, 200);
  assert.equal(s.gqlCalls(), 0);
});

test("a stop is 200 with no dispatch and no activity", async () => {
  const s = setup();
  const res = await post(event({ action: "prompted", agentActivity: { signal: "stop" } }), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.gqlCalls(), 0);
  assert.equal(s.dispatches.length, 0);
});

test("a session without an issue gets a plain answer and no dispatch", async () => {
  const s = setup();
  const res = await post(event({ agentSession: { id: "sess", issueId: null } }), s.deps);
  assert.equal(res.status, 200);
  assert.deepEqual(s.activities, [{ type: "response", body: NOT_A_TICKET }]);
  assert.equal(s.dispatches.length, 0);
});

test("unmet conditions get an elicitation listing every missing item", async () => {
  const s = setup({ issue: { delegate: { id: "someone" }, state: { id: "s", name: "Done", type: "completed", position: 0 }, labels: { nodes: [] } } });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.activities.length, 1);
  assert.equal(s.activities[0].type, "elicitation");
  assert.equal(s.activities[0].body, cantStartYet([MISSING.delegate, MISSING.state, MISSING.repoLabel]));
  assert.equal(s.dispatches.length, 0);
});

test("a reply while the ticket is In Progress says the run did not get it and dispatches nothing", async () => {
  const s = setup({ issue: { state: { id: "s2", name: "In Progress", type: "started", position: 1 } } });
  await post(event({ action: "prompted", agentActivity: { signal: null } }), s.deps);
  assert.equal(s.activities[0].body, cantStartYet([MISSING.started]));
  assert.ok(!s.activities[0].body.includes(MISSING.state));
  assert.equal(s.dispatches.length, 0);
});

const PROG = { id: "s2", name: "In Progress", type: "started", position: 1 };
const REVIEW = { id: "s3", name: "In Review", type: "started", position: 2 };
test("a reply on a ticket In Review dispatches a run: a finished run left it there", async () => {
  const s = setup({ issue: { state: REVIEW, team: { states: { nodes: [PROG, REVIEW] } } } });
  await post(event({ action: "prompted", agentActivity: { signal: null } }), s.deps);
  assert.equal(s.dispatches.length, 1);
  assert.equal(s.activities[0].type, "thought");
});

test("a reply on a ticket In Progress is refused even when the team has In Review", async () => {
  const s = setup({ issue: { state: PROG, team: { states: { nodes: [PROG, REVIEW] } } } });
  await post(event({ action: "prompted", agentActivity: { signal: null } }), s.deps);
  assert.equal(s.activities[0].body, cantStartYet([MISSING.started]));
  assert.equal(s.dispatches.length, 0);
});

test("a prompted reply is checked like a created event", async () => {
  const s = setup();
  await post(event({ action: "prompted", agentActivity: { signal: null } }), s.deps);
  assert.equal(s.dispatches.length, 1);
});

test("all met: one dispatch with exactly four keys, then a thought", async () => {
  const s = setup();
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.dispatches.length, 1);
  assert.equal(s.dispatches[0].repo, "acme/app");
  assert.deepEqual(Object.keys(s.dispatches[0].payload).sort(), ["issueId", "issueIdentifier", "requestedAt", "sessionId"]);
  assert.deepEqual(s.dispatches[0].payload, { issueId: "iss", issueIdentifier: "ENG-1", sessionId: "sess", requestedAt: CREATED_AT });
  assert.deepEqual(s.activities, [{ type: "thought", body: dispatched("acme/app"), ephemeral: true }]);
});

test("not-installed names the repo in an elicitation", async () => {
  const s = setup({ dispatch: async () => "not-installed" });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.activities[0].type, "elicitation");
  assert.equal(s.activities[0].body, appNotInstalled("acme/app"));
});

test("a dispatch that throws says reply to try again, with 200, and logs no message", async () => {
  const s = setup({ dispatch: async () => { throw new Error("GH-TOKEN-LEAK"); } });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.activities[0].type, "error");
  assert.equal(s.activities[0].body, DISPATCH_FAILED);
  assert.ok(!s.activities[0].body.includes("GH-TOKEN-LEAK"));
  assert.ok(!JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls).includes("GH-TOKEN-LEAK"));
});

test("a ticket lookup that throws is treated the same way", async () => {
  const s = setup({ ticketThrows: true });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.activities[0].type, "error");
  assert.equal(s.activities[0].body, DISPATCH_FAILED);
  assert.ok(!JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls).includes("TOP-SECRET-TEXT"));
  assert.equal(s.dispatches.length, 0);
});

test("dispatch throws and posting throws: 500", async () => {
  const s = setup({ postThrows: true, dispatch: async () => { throw new Error("x"); } });
  assert.equal((await post(event(), s.deps)).status, 500);
});

test("dispatch sent, posting throws: 200", async () => {
  const s = setup({ postThrows: true });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.dispatches.length, 1);
});

test("unmet conditions and posting throws: 500 so Linear can retry", async () => {
  const s = setup({ postThrows: true, issue: { delegate: { id: "someone" } } });
  assert.equal((await post(event(), s.deps)).status, 500);
});

test("withTimeout aborts a slow fetch with a TimeoutError", async () => {
  const slow = ((_u: unknown, init?: RequestInit) =>
    new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  await assert.rejects(withTimeout(slow, 10)("https://x.example"), { name: "TimeoutError" });
});

const logged = () => JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls);

test("a PKCS#1 key reaches the log with its conversion hint", async () => {
  const s = setup();
  const res = await worker.fetch(
    new Request("https://w.example/", { method: "POST", body: JSON.stringify(event()), headers: { "Linear-Signature": await sign(JSON.stringify(event()), SECRET) } }),
    { ...env, FACTORY_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----" },
    { gql: s.deps.gql, now: s.deps.now });
  assert.equal(res.status, 200);
  assert.ok(logged().includes("convert the key to PKCS#8"));
});

test("a GitHub status error reaches the log", async () => {
  const s = setup({ dispatch: async () => { throw new SafeError("GitHub dispatch failed: HTTP 422"); } });
  await post(event(), s.deps);
  assert.ok(logged().includes("HTTP 422"));
});

test("a GraphQL error message from Linear never reaches the log", async () => {
  const fetchFn = (async (url: string | URL | Request) => String(url).endsWith("/oauth/token")
    ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }))
    : new Response(JSON.stringify({ errors: [{ message: "GQL-TICKET-TEXT" }] }))) as typeof fetch;
  const s = setup();
  await post(event(), { ...s.deps, gql: createLinear({ clientId: "i", clientSecret: "s" }, fetchFn) });
  assert.ok(logged().includes("factory:"));
  assert.ok(!logged().includes("GQL-TICKET-TEXT"));
});

test("a ticket under a spec with an open blocker is refused with the blockers sentence", async () => {
  const s = setup({ issue: {
    parent: { id: "p", identifier: "ENG-9", url: "https://linear.app/x/issue/ENG-9", delegate: null, state: { type: "unstarted" } },
    inverseRelations: { nodes: [{ type: "blocks", issue: { id: "b", identifier: "ENG-2", url: "https://linear.app/x/issue/ENG-2", state: { type: "unstarted" } } }] },
  } });
  await post(event(), s.deps);
  assert.equal(s.dispatches.length, 0);
  assert.equal(s.activities[0].type, "elicitation");
  assert.equal(s.activities[0].body, cantStartYet([MISSING.blockers(
    [{ identifier: "ENG-2", url: "https://linear.app/x/issue/ENG-2" }], { identifier: "ENG-9", url: "https://linear.app/x/issue/ENG-9" })]));
});

const undelegated = { delegate: null };

test("a mention on an undelegated ticket delegates it to the app, then dispatches once", async () => {
  const s = setup({ issue: undelegated });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.deepEqual(s.delegated, [{ id: "iss", delegateId: "app" }]);
  assert.deepEqual(s.order, ["delegate", "dispatch"]);
  assert.deepEqual(s.activities, [{ type: "thought", body: dispatched("acme/app"), ephemeral: true }]);
});

test("a mention on an undelegated ticket without a repo label delegates it and lists only the other conditions", async () => {
  const s = setup({ issue: { ...undelegated, labels: { nodes: [] } } });
  await post(event(), s.deps);
  assert.deepEqual(s.delegated, [{ id: "iss", delegateId: "app" }]);
  assert.equal(s.dispatches.length, 0);
  assert.deepEqual(s.activities, [{ type: "elicitation", body: cantStartYet([MISSING.repoLabel]) }]);
});

test("a mention on a ticket delegated elsewhere keeps that delegate and asks for the delegation", async () => {
  const s = setup({ issue: { delegate: { id: "other-agent" } } });
  await post(event(), s.deps);
  assert.equal(s.delegated.length, 0);
  assert.equal(s.dispatches.length, 0);
  assert.deepEqual(s.activities, [{ type: "elicitation", body: cantStartYet([MISSING.delegate]) }]);
});

test("a prompted reply on an undelegated ticket does not delegate it", async () => {
  const s = setup({ issue: undelegated });
  await post(event({ action: "prompted", agentActivity: { signal: null } }), s.deps);
  assert.equal(s.delegated.length, 0);
  assert.equal(s.dispatches.length, 0);
  assert.deepEqual(s.activities, [{ type: "elicitation", body: cantStartYet([MISSING.delegate]) }]);
});

test("a failed delegation says reply to try again, dispatches nothing, and logs no message", async () => {
  const s = setup({ issue: undelegated, delegateThrows: true });
  const res = await post(event(), s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.dispatches.length, 0);
  assert.deepEqual(s.activities, [{ type: "error", body: DISPATCH_FAILED }]);
  assert.ok(logged().includes("factory: setting the delegate failed"));
  assert.ok(!logged().includes("DELEGATE-SECRET-TEXT"));
});
