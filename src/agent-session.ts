// Every Linear agent-session API call lives here.
import { mutate, type Gql } from "./linear.ts";
import { REPLY_TAKEN, REQUEST_TAKEN } from "./voice.ts";

export type Activity = {
  type: "thought" | "response" | "elicitation" | "error";
  body: string;
  ephemeral?: boolean;
  // An elicitation can offer choices; Linear shows them as buttons (signal "select").
  options?: { label: string; value: string }[];
};

export function postActivity(gql: Gql, sessionId: string, activity: Activity): Promise<void> {
  return mutate(gql, "agentActivityCreate",
    `mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }`,
    {
      input: {
        agentSessionId: sessionId,
        content: { type: activity.type, body: activity.body },
        ephemeral: activity.ephemeral,
        ...(activity.options && { signal: "select", signalMetadata: { options: activity.options } }),
      },
    });
}

// A tool use, shown in the session as "action parameter". An ephemeral one is replaced by the next activity.
// With a result, Linear shows it as a finished row: "Ran npm test" and "41 passed".
export function postAction(
  gql: Gql, sessionId: string, a: { action: string; parameter: string; result?: string; ephemeral?: boolean },
): Promise<void> {
  return mutate(gql, "agentActivityCreate",
    `mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }`,
    {
      input: {
        agentSessionId: sessionId,
        content: { type: "action", action: a.action, parameter: a.parameter, ...(a.result !== undefined && { result: a.result }) },
        ephemeral: a.ephemeral,
      },
    });
}

const updateSession = (gql: Gql, sessionId: string, input: object) =>
  mutate(gql, "agentSessionUpdate",
    `mutation($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }`,
    { id: sessionId, input });

export function addLink(gql: Gql, sessionId: string, label: string, url: string): Promise<void> {
  return updateSession(gql, sessionId, { addedExternalUrls: [{ label, url }] });
}

export type PlanStatus = "pending" | "inProgress" | "completed" | "canceled";
export type PlanStep = { content: string; status: PlanStatus };

// The session's checklist (developer preview). Linear replaces the whole array on every update; it takes 1 to 100
// entries, so an empty checklist is sent as null, which clears it.
export function setPlan(gql: Gql, sessionId: string, plan: PlanStep[]): Promise<void> {
  return updateSession(gql, sessionId, { plan: plan.length > 0 ? plan : null });
}

// The session's title in Linear, 1 to 255 characters.
export function setSummary(gql: Gql, sessionId: string, summary: string): Promise<void> {
  return updateSession(gql, sessionId, { summary });
}

// The comment Linear opens for an agent session; replies under it are the session's thread.
export const THREAD_ROOT = "This thread is for an agent session";

type ActivityNode = {
  createdAt: string;
  signal: string | null;
  content: { __typename: string; body?: string };
};

export async function getSession(gql: Gql, sessionId: string): Promise<{
  stopRequestedAt: string | null;
  dismissedAt: string | null;
  messages: { from: "person" | "agent"; body: string; at: string }[];
  taken: string[];
}> {
  const { viewer, agentSession } = await gql<{ viewer: { id: string }; agentSession: {
    dismissedAt?: string | null; activities: { nodes: ActivityNode[] };
    comment?: { id: string; body: string; createdAt: string; user: { id: string } | null } | null;
  } }>(
    `query($id: String!) { viewer { id } agentSession(id: $id) {
      dismissedAt
      comment { id body createdAt user { id } }
      activities(first: 100) { nodes {
        createdAt signal
        content { __typename
          ... on AgentActivityPromptContent { body }
          ... on AgentActivityThoughtContent { body }
          ... on AgentActivityResponseContent { body }
          ... on AgentActivityElicitationContent { body }
          ... on AgentActivityErrorContent { body }
        }
      } }
    } }`,
    { id: sessionId },
  );
  // Linear returns newest first; callers compare stopRequestedAt and dismissedAt with
  // their own start time because sessions are reused.
  const nodes = [...agentSession.activities.nodes]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const stops = nodes.filter((n) => n.signal === "stop");
  const messages: { from: "person" | "agent"; body: string; at: string }[] = [];
  const taken: string[] = [];
  // A mention starts a session with no prompt activity: the person's words are the session's comment.
  const c = agentSession.comment;
  if (c?.user && c.user.id !== viewer.id && !c.body.startsWith(THREAD_ROOT)) messages.push({ from: "person", body: c.body, at: c.createdAt });
  for (const n of nodes) {
    if (n.signal === "stop") continue;
    const t = n.content.__typename;
    const body = n.content.body ?? "";
    if (t === "AgentActivityPromptContent") messages.push({ from: "person", body, at: n.createdAt });
    else if (t === "AgentActivityResponseContent" || t === "AgentActivityElicitationContent" ||
             t === "AgentActivityErrorContent") messages.push({ from: "agent", body, at: n.createdAt });
    else if (t === "AgentActivityThoughtContent" && (body === REPLY_TAKEN || body === REQUEST_TAKEN)) taken.push(n.createdAt);
  }
  return {
    stopRequestedAt: stops.length ? stops[stops.length - 1].createdAt : null,
    dismissedAt: agentSession.dismissedAt ?? null,
    messages,
    taken,
  };
}
