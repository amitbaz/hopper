// Linear as a person: the suite creates, delegates and deletes tickets with a person's API key or
// OAuth token, never the App's credentials. Ticket reads reuse the factory's own query.
import { getTicket, mutate, pickStates, setDelegate, type Gql, type State } from "../linear.ts";
import { THREAD_ROOT } from "../agent-session.ts";
import type { E2eLinear, SessionView } from "./clients.ts";

const GRAPHQL_URL = "https://api.linear.app/graphql";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A personal API key goes in the header as is; an OAuth token as a bearer token.
export function personalGql(key: string, fetchFn: typeof fetch = fetch): Gql {
  const authorization = key.startsWith("lin_api_") ? key : `Bearer ${key}`;
  return async <T>(query: string, variables?: object): Promise<T> => {
    const res = await fetchFn(GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authorization },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Linear request failed: HTTP ${res.status}`);
    const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(`Linear: ${json.errors[0].message}`);
    return json.data as T;
  };
}

type LabelRow = { id: string; name: string; parent: { name: string } | null; team: { id: string } | null };

// `repo:owner/name` is stored as `owner/name` under a `repo` group, so both shapes match.
export function labelMatches(l: { name: string; parent: string | null }, form: string): boolean {
  return l.name === form || (l.parent !== null && (`${l.parent}:${l.name}` === form || `${l.parent}/${l.name}` === form));
}

export function createE2eLinear(gql: Gql): E2eLinear {
  async function label(teamId: string, form: string, teamKey: string): Promise<string> {
    const names = [...new Set([form, form.slice(form.indexOf(":") + 1)])];
    const { issueLabels } = await gql<{ issueLabels: { nodes: LabelRow[] } }>(
      `query($names: [String!]) { issueLabels(first: 50, filter: { name: { in: $names } }) {
        nodes { id name parent { name } team { id } } } }`, { names });
    const found = issueLabels.nodes.filter((l) =>
      (l.team === null || l.team.id === teamId) && labelMatches({ name: l.name, parent: l.parent?.name ?? null }, form));
    if (found.length !== 1) throw new Error(`Linear label "${form}" ${found.length ? "is ambiguous" : "was not found"} in team ${teamKey}`);
    return found[0].id;
  }

  async function user(foreman: string): Promise<string> {
    if (UUID.test(foreman)) return foreman;
    const { users } = await gql<{ users: { nodes: { id: string; name: string; displayName: string }[] } }>(
      `query { users(first: 250) { nodes { id name displayName } } }`);
    const found = users.nodes.filter((u) => u.name === foreman || u.displayName === foreman);
    if (found.length !== 1)
      throw new Error(`Linear user "${foreman}" ${found.length ? "is ambiguous" : "was not found"}: set E2E_FOREMAN to its id`);
    return found[0].id;
  }

  async function threadRoot(issueId: string): Promise<{ id: string; sessionId: string | null } | null> {
    const { issue } = await gql<{ issue: { comments: { nodes: { id: string; body: string; parent: { id: string } | null; agentSession: { id: string } | null }[] } } }>(
      `query($id: String!) { issue(id: $id) { comments(first: 100) { nodes { id body parent { id } agentSession { id } } } } }`, { id: issueId });
    const root = issue.comments.nodes.find((c) => !c.parent && c.body.startsWith(THREAD_ROOT));
    return root ? { id: root.id, sessionId: root.agentSession?.id ?? null } : null;
  }

  return {
    async resolve(c) {
      const { teams } = await gql<{ teams: { nodes: { id: string; states: { nodes: State[] } }[] } }>(
        `query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id states { nodes { id name type position } } } } }`,
        { key: c.linearTeam });
      const team = teams.nodes[0];
      if (!team) throw new Error(`Linear team ${c.linearTeam} was not found`);
      const teamId = team.id;
      const stateId = pickStates(team.states.nodes).triaged?.id;
      if (!stateId) throw new Error(`Linear team ${c.linearTeam} has no Backlog or Todo state`);
      return {
        teamId,
        stateId,
        markerLabelId: await label(teamId, c.markerLabel, c.linearTeam),
        repoLabelId: await label(teamId, c.repoLabel, c.linearTeam),
        foremanId: await user(c.foreman),
      };
    },
    async createIssue(input) {
      const res = await gql<{ issueCreate: { success: boolean; issue: { id: string; identifier: string; url: string; branchName: string } | null } }>(
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url branchName } } }`,
        { input });
      if (!res.issueCreate.success || !res.issueCreate.issue) throw new Error("Linear issueCreate did not succeed");
      return res.issueCreate.issue;
    },
    delegate: (issueId, userId) => setDelegate(gql, issueId, userId),
    ticket: (issueId) => getTicket(gql, issueId),
    async session(issueId): Promise<SessionView | null> {
      const root = await threadRoot(issueId);
      if (!root) return null;
      const { comment } = await gql<{ comment: { children: { nodes: { body: string; createdAt: string; user: { id: string } | null }[] } } }>(
        `query($id: String!) { comment(id: $id) { children(first: 100) { nodes { body createdAt user { id } } } } }`, { id: root.id });
      const replies = [...comment.children.nodes]
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .map((c) => ({ authorId: c.user?.id ?? null, body: c.body }));
      if (!root.sessionId) return { replies, activities: [] };
      const { agentSession } = await gql<{ agentSession: { activities: { nodes: { createdAt: string; content: { __typename: string; body?: string } }[] } } }>(
        `query($id: String!) { agentSession(id: $id) { activities(first: 100) { nodes { createdAt
          content { __typename
            ... on AgentActivityPromptContent { body }
            ... on AgentActivityThoughtContent { body }
            ... on AgentActivityResponseContent { body }
            ... on AgentActivityElicitationContent { body }
            ... on AgentActivityErrorContent { body }
          } } } } }`, { id: root.sessionId });
      const activities = [...agentSession.activities.nodes]
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .map((n) => ({ type: n.content.__typename.replace(/^AgentActivity(.)(.*)Content$/, (_m, a: string, b: string) => a.toLowerCase() + b), body: n.content.body ?? "" }));
      return { replies, activities };
    },
    async replyInSession(issueId, body) {
      const root = await threadRoot(issueId);
      if (!root) throw new Error("the ticket has no agent session thread to reply in");
      await mutate(gql, "commentCreate",
        `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
        { input: { issueId, parentId: root.id, body } });
    },
    deleteIssue: (id) => mutate(gql, "issueDelete", `mutation($id: String!) { issueDelete(id: $id) { success } }`, { id }),
  };
}
