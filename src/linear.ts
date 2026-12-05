// Web standards only: this file runs in a Cloudflare worker and in a Node script.
import { START_STATES, type Label } from "./conditions.ts";
import { SafeError } from "./safe-error.ts";

export const LINEAR_SCOPES = "read,write,app:assignable,app:mentionable";

const TOKEN_URL = "https://api.linear.app/oauth/token";
const GRAPHQL_URL = "https://api.linear.app/graphql";

export type Gql = <T>(query: string, variables?: object) => Promise<T>;

// A file a ticket links to on Linear's upload host, which answers 401 without the app's token.
export type Upload = { bytes: Uint8Array; ext: string };
export const UPLOAD_HOST = "uploads.linear.app";
export const UPLOAD_MAX_BYTES = 10_000_000;
// The types an agent can open: images and PDFs.
const UPLOAD_TYPES: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf",
};

// Only https on the upload host itself, so a ticket's link can never carry the token elsewhere.
function isUploadUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return u.protocol === "https:" && u.hostname === UPLOAD_HOST && u.port === "" && u.username === "" && u.password === "";
}

// Error messages carry the status only, never response bodies, tokens or secrets.
export function createLinear(
  creds: { clientId: string; clientSecret: string },
  fetchFn: typeof fetch = fetch,
): Gql & { upload(url: string): Promise<Upload> } {
  type Cached = { token: Promise<string>; expiresAt: number };
  let cached: Cached | null = null;

  function newToken(): Cached {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      scope: LINEAR_SCOPES,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    });
    const entry: Cached = { expiresAt: Infinity, token: Promise.resolve("") };
    entry.token = (async () => {
      const res = await fetchFn(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      if (!res.ok) throw new SafeError(`Linear token request failed: HTTP ${res.status}`);
      const json = (await res.json()) as { access_token: string; expires_in: number };
      entry.expiresAt = Date.now() + (json.expires_in - 60) * 1000;
      return json.access_token;
    })();
    // A failed request must not stay cached for the next caller.
    entry.token.catch(() => { if (cached === entry) cached = null; });
    return entry;
  }

  function current(): Cached {
    if (!cached || cached.expiresAt <= Date.now()) cached = newToken();
    return cached;
  }

  async function send(entry: Cached, query: string, variables?: object): Promise<Response> {
    return fetchFn(GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await entry.token}` },
      body: JSON.stringify({ query, variables }),
    });
  }

  // The token goes to the upload host only. A redirect is followed once, without it, and to https only.
  async function upload(url: string): Promise<Upload> {
    if (!isUploadUrl(url)) throw new SafeError("Not a Linear upload link");
    const get = async (entry: Cached) =>
      fetchFn(url, { headers: { Authorization: `Bearer ${await entry.token}` }, redirect: "manual" });
    let used = current();
    let res = await get(used);
    if (res.status === 401) {
      if (cached === used) cached = null;
      used = current();
      res = await get(used);
    }
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get("location");
      if (!to || !URL.canParse(to, url) || new URL(to, url).protocol !== "https:") throw new SafeError("Linear upload redirect refused");
      res = await fetchFn(new URL(to, url).toString(), { redirect: "error" });
    }
    if (!res.ok) throw new SafeError(`Linear upload request failed: HTTP ${res.status}`);
    const ext = UPLOAD_TYPES[(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()];
    if (!ext) throw new SafeError("Linear upload has a type an agent cannot open");
    if (Number(res.headers.get("content-length") ?? 0) > UPLOAD_MAX_BYTES) throw new SafeError("Linear upload is too large");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > UPLOAD_MAX_BYTES) throw new SafeError("Linear upload is too large");
    return { bytes, ext };
  }

  const gql = async <T>(query: string, variables?: object): Promise<T> => {
    let used = current();
    let res = await send(used, query, variables);
    if (res.status === 401) {
      if (cached === used) cached = null; // concurrent 401s share one replacement
      used = current();
      res = await send(used, query, variables);
    }
    if (!res.ok) throw new SafeError(`Linear request failed: HTTP ${res.status}`);
    const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(json.errors[0].message);
    return json.data as T;
  };
  return Object.assign(gql, { upload });
}

export type State = { id: string; name: string; type: string; position: number };
export type Ticket = {
  id: string; identifier: string; title: string; description: string; url: string; branchName: string;
  delegateId: string | null;
  parent: { id: string; identifier: string; url: string; delegateId: string | null; stateType: string } | null;
  blockers: Blocker[];
  state: State;
  teamStates: State[];
  labels: Label[];
  comments: { id: string; author: string; authorId: string | null; authorUrl: string | null; body: string; createdAt: string }[];
};

export type Blocker = { id: string; identifier: string; url: string; stateType: string };

const STATE = "id name type position";
const BLOCKERS = `inverseRelations(first: 50) { nodes { type issue { id identifier url state { type } } } }`;

type Relations = { nodes: { type: string; issue: { id: string; identifier: string; url: string; state: { type: string } } }[] };

// Only "blocks" relations count; the relation's relatedIssue is the issue itself.
const blockersOf = (r: Relations): Blocker[] =>
  r.nodes.filter((n) => n.type === "blocks")
    .map((n) => ({ id: n.issue.id, identifier: n.issue.identifier, url: n.issue.url, stateType: n.issue.state.type }));

type IssueData = {
  id: string; identifier: string; title: string; description: string | null; url: string; branchName: string;
  delegate: { id: string } | null;
  parent: { id: string; identifier: string; url: string; delegate: { id: string } | null; state: { type: string } } | null;
  inverseRelations: Relations;
  state: State;
  team: { states: { nodes: State[] } };
  labels: { nodes: { id: string; name: string; parent: { name: string } | null }[] };
  comments: { nodes: { id: string; body: string; createdAt: string; user: { id: string; name: string; url: string } | null }[] };
};

export async function getTicket(gql: Gql, issueId: string): Promise<Ticket> {
  const { issue } = await gql<{ issue: IssueData }>(
    `query($id: String!) { issue(id: $id) {
      id identifier title description url branchName
      delegate { id }
      parent { id identifier url delegate { id } state { type } }
      ${BLOCKERS}
      state { ${STATE} }
      team { states(first: 100) { nodes { ${STATE} } } }
      labels(first: 50) { nodes { id name parent { name } } }
      comments(first: 100) { nodes { id body createdAt user { id name url } } }
    } }`,
    { id: issueId },
  );
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description ?? "",
    url: issue.url,
    branchName: issue.branchName,
    delegateId: issue.delegate?.id ?? null,
    parent: issue.parent && {
      id: issue.parent.id, identifier: issue.parent.identifier, url: issue.parent.url,
      delegateId: issue.parent.delegate?.id ?? null, stateType: issue.parent.state.type,
    },
    blockers: blockersOf(issue.inverseRelations),
    state: issue.state,
    teamStates: issue.team.states.nodes,
    labels: issue.labels.nodes.map((l) => ({ id: l.id, name: l.name, parent: l.parent?.name ?? null })),
    // Linear returns connections newest first.
    comments: issue.comments.nodes
      .map((c) => ({ id: c.id, author: c.user?.name ?? "unknown", authorId: c.user?.id ?? null, authorUrl: c.user?.url ?? null, body: c.body, createdAt: c.createdAt }))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
  };
}

export type Child = {
  id: string; identifier: string; url: string; title: string; branchName: string;
  state: State; teamStates: State[]; sortOrder: number; blockers: Blocker[];
};

export async function getChildren(gql: Gql, issueId: string): Promise<Child[]> {
  const { issue } = await gql<{ issue: { children: { nodes: {
    id: string; identifier: string; url: string; title: string; branchName: string; subIssueSortOrder: number | null;
    state: State; team: { states: { nodes: State[] } }; inverseRelations: Relations;
  }[] } } }>(
    `query($id: String!) { issue(id: $id) { children(first: 50) { nodes {
      id identifier url title branchName subIssueSortOrder
      state { ${STATE} }
      team { states(first: 100) { nodes { ${STATE} } } }
      ${BLOCKERS}
    } } } }`,
    { id: issueId },
  );
  return issue.children.nodes
    .map((c) => ({
      id: c.id, identifier: c.identifier, url: c.url, title: c.title, branchName: c.branchName,
      state: c.state, teamStates: c.team.states.nodes, sortOrder: c.subIssueSortOrder ?? 0,
      blockers: blockersOf(c.inverseRelations),
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

export async function getComment(gql: Gql, id: string): Promise<{ body: string; authorId: string | null }> {
  const { comment } = await gql<{ comment: { body: string; user: { id: string } | null } }>(
    `query($id: String!) { comment(id: $id) { body user { id } } }`, { id });
  return { body: comment.body, authorId: comment.user?.id ?? null };
}

export async function appUserId(gql: Gql): Promise<string> {
  return (await gql<{ viewer: { id: string } }>(`query { viewer { id } }`)).viewer.id;
}

export async function mutate(gql: Gql, field: string, query: string, variables: object): Promise<void> {
  const res = await gql<Record<string, { success: boolean }>>(query, variables);
  if (!res[field]?.success) throw new SafeError(`Linear ${field} did not succeed`);
}

export function setState(gql: Gql, issueId: string, stateId: string): Promise<void> {
  return mutate(gql, "issueUpdate",
    `mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`,
    { id: issueId, stateId });
}

export function setDelegate(gql: Gql, issueId: string, delegateId: string | null): Promise<void> {
  return mutate(gql, "issueUpdate",
    `mutation($id: String!, $delegateId: String) { issueUpdate(id: $id, input: { delegateId: $delegateId }) { success } }`,
    { id: issueId, delegateId });
}

export function clearDelegate(gql: Gql, issueId: string): Promise<void> {
  return setDelegate(gql, issueId, null);
}

export async function postComment(gql: Gql, issueId: string, body: string): Promise<string> {
  const res = await gql<{ commentCreate?: { success: boolean; comment?: { id: string } } }>(
    `mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success comment { id } } }`,
    { issueId, body });
  if (!res.commentCreate?.success || !res.commentCreate.comment) throw new SafeError("Linear commentCreate did not succeed");
  return res.commentCreate.comment.id;
}

export function updateComment(gql: Gql, id: string, body: string): Promise<void> {
  return mutate(gql, "commentUpdate",
    `mutation($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }`,
    { id, input: { body } });
}

export function removeLabel(gql: Gql, issueId: string, labelId: string): Promise<void> {
  return mutate(gql, "issueRemoveLabel",
    `mutation($id: String!, $labelId: String!) { issueRemoveLabel(id: $id, labelId: $labelId) { success } }`,
    { id: issueId, labelId });
}

export function addEyes(gql: Gql, issueId: string): Promise<void> {
  return mutate(gql, "reactionCreate",
    `mutation($issueId: String!, $emoji: String!) { reactionCreate(input: { issueId: $issueId, emoji: $emoji }) { success } }`,
    { issueId, emoji: "eyes" });
}

// The one rule for the team's In Review state.
const isInReview = (s: Pick<State, "type" | "name">) => s.type === "started" && s.name.toLowerCase() === "in review";

// Whoever made the move: a person may restore a ticket whose run died.
// A move into In Review counts too: a run that finished there can't be told from one the request asked for.
export async function leftStartedAfter(gql: Gql, issueId: string, since: string): Promise<boolean> {
  const { issue } = await gql<{ issue: { history: { nodes: {
    createdAt: string;
    fromState: { type: string } | null; toState: { type: string; name: string } | null;
  }[] } } }>(
    `query($id: String!) { issue(id: $id) { history(first: 50) { nodes {
      createdAt fromState { type } toState { type name }
    } } } }`,
    { id: issueId },
  );
  return issue.history.nodes.some((h) =>
    h.fromState?.type === "started" && h.toState !== null &&
    (START_STATES.includes(h.toState.type) || isInReview(h.toState)) &&
    Date.parse(h.createdAt) > Date.parse(since));
}

export function pickStates(states: State[]): { inProgress?: State; inReview?: State; triaged?: State } {
  const byPos = (type: string) => states.filter((s) => s.type === type).sort((a, b) => a.position - b.position);
  const started = byPos("started");
  return {
    inProgress: started[0],
    inReview: started.find(isInReview),
    triaged: byPos("backlog")[0] ?? byPos("unstarted")[0],
  };
}
