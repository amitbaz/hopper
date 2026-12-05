// Web standards only: this file runs in a Cloudflare worker.
import { checkConditions } from "./conditions.ts";
import { createGitHubApp, type DispatchPayload } from "./github-app.ts";
import { postActivity, type Activity } from "./agent-session.ts";
import { createLinear, getTicket, setDelegate, type Gql } from "./linear.ts";
import { describeError } from "./safe-error.ts";
import { DISPATCH_FAILED, NOT_A_TICKET, appNotInstalled, cantStartYet, dispatched as askedToStart } from "./voice.ts";
import { parseEvent, verifySignature, type SessionEvent } from "./webhook.ts";

export type Env = {
  LINEAR_WEBHOOK_SECRET: string;
  LINEAR_CLIENT_ID: string;
  LINEAR_CLIENT_SECRET: string;
  FACTORY_APP_ID: string;
  FACTORY_APP_PRIVATE_KEY: string;
};

export type Deps = {
  gql?: Gql;
  github?: { dispatch(repo: string, payload: DispatchPayload): Promise<"sent" | "not-installed"> };
  now?: () => number;
};

// Linear gives us 5 s in total and the whole sequence measured 1.8 s, so no call may hang.
const CALL_TIMEOUT_MS = 2500;
export const withTimeout = (fetchFn: typeof fetch, ms = CALL_TIMEOUT_MS): typeof fetch =>
  (input, init) => fetchFn(input, { ...init, signal: AbortSignal.timeout(ms) });

// Module scope, so the Linear token is reused across requests in one isolate.
let linear: { key: string; gql: Gql } | null = null;
function linearFor(env: Env): Gql {
  const key = `${env.LINEAR_CLIENT_ID}:${env.LINEAR_CLIENT_SECRET}`;
  if (linear?.key !== key)
    linear = {
      key,
      gql: createLinear({ clientId: env.LINEAR_CLIENT_ID, clientSecret: env.LINEAR_CLIENT_SECRET },
        withTimeout((input, init) => fetch(input, init))),
    };
  return linear.gql;
}

const logError = (step: string, err: unknown) => console.error(`factory: ${step} failed: ${describeError(err)}`);

const TRY_AGAIN: Activity = { type: "error", body: DISPATCH_FAILED };

async function decide(
  event: SessionEvent, gql: Gql, env: Env, deps: Deps,
): Promise<{ say: Activity; dispatched: boolean }> {
  if (!event.issueId) return { say: { type: "response", body: NOT_A_TICKET }, dispatched: false };
  let step = "lookup";
  try {
    let ticket = await getTicket(gql, event.issueId);
    // A mention opens a session without a delegate. Only a new session takes the ticket:
    // a stop clears the delegate, and a reply after it must not start a run.
    if (event.action === "created" && ticket.delegateId === null) {
      step = "setting the delegate";
      await setDelegate(gql, ticket.id, event.appUserId);
      ticket = { ...ticket, delegateId: event.appUserId };
    }
    step = "dispatch";
    const check = checkConditions(ticket, event.appUserId);
    if (!check.ok)
      return { say: { type: "elicitation", body: cantStartYet(check.missing) }, dispatched: false };
    const github = deps.github ?? createGitHubApp(
      env.FACTORY_APP_ID, env.FACTORY_APP_PRIVATE_KEY, withTimeout((input, init) => fetch(input, init)));
    const result = await github.dispatch(check.repo, {
      issueId: ticket.id,
      issueIdentifier: ticket.identifier,
      sessionId: event.sessionId,
      requestedAt: event.createdAt,
    });
    if (result === "not-installed")
      return { say: { type: "elicitation", body: appNotInstalled(check.repo) }, dispatched: false };
    return { say: { type: "thought", body: askedToStart(check.repo), ephemeral: true }, dispatched: true };
  } catch (err) {
    logError(step, err);
    return { say: TRY_AGAIN, dispatched: false };
  }
}

export async function handle(request: Request, env: Env, deps: Deps = {}): Promise<Response> {
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await request.text();
  if (!(await verifySignature(raw, request.headers.get("Linear-Signature"), env.LINEAR_WEBHOOK_SECRET)))
    return new Response("unauthorized", { status: 401 });

  let body: unknown;
  try { body = JSON.parse(raw); } catch { return new Response("ignored"); }
  const event = parseEvent(body, (deps.now ?? Date.now)());
  // A stop is never a reply: nothing runs here, and the script watches Linear itself.
  if ("ignore" in event) {
    console.log(`factory: ignored: ${event.ignore}`);
    return new Response("ignored");
  }
  if (event.stop) return new Response("ignored");

  const gql = deps.gql ?? linearFor(env);
  const { say, dispatched } = await decide(event, gql, env, deps);
  try {
    await postActivity(gql, event.sessionId, say);
  } catch (err) {
    logError("posting to the session", err);
    // Once the dispatch is out, a missing message must not make Linear retry it.
    return new Response("could not post", { status: dispatched ? 200 : 500 });
  }
  return new Response("ok");
}

export default { fetch: handle };
