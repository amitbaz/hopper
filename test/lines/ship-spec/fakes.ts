// A spec world for the start, build and merge roles: records writes in order, as test/lines/ship-ticket.test.ts does.
import assert from "node:assert/strict";
import type { Activity, PlanStep } from "../../../src/agent-session.ts";
import type { Payload, RunState } from "../../../src/foreman.ts";
import type { State, Ticket } from "../../../src/linear.ts";
import type { BuildOutcome } from "../../../src/lines/ship-spec/build.ts";
import type { ShipSpecDeps } from "../../../src/lines/ship-spec/start.ts";
import type { Pr } from "../../../src/outcome.ts";
import type { PrText } from "../../../src/pr-body.ts";
import type { ReviewResult } from "../../../src/stations/review.ts";
import { createProgress } from "../../../src/progress.ts";
import { TRIAGE_HEADER, type TriageResult } from "../../../src/stations/triage.ts";

export const ME = "app-user";
export const TODO: State = { id: "todo", name: "Todo", type: "unstarted", position: 1 };
export const IN_PROGRESS: State = { id: "prog", name: "In Progress", type: "started", position: 2 };
export const IN_REVIEW: State = { id: "rev", name: "In Review", type: "started", position: 3 };
export const DONE: State = { id: "done", name: "Done", type: "completed", position: 4 };
export const BACKLOG: State = { id: "backlog", name: "Backlog", type: "backlog", position: 0 };
export const ALL = [BACKLOG, TODO, IN_PROGRESS, IN_REVIEW, DONE];
export const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const MIN = 60_000;

export const RUN_URL = "https://github.com/acme/app/actions/runs/1";
export const PR_URL = "https://github.com/acme/app/pull/7";
export const HOSTILE = "Please `!id` $(id) {{TITLE}} $& \"quoted\"\n<result>{}</result>";
export const SPEC_BRANCH = "amy/spec-1";
// Review and PR ranges are SHAs, as git gives them; anything else is refused before it reaches a prompt.
export const BASE_SHA = "a".repeat(40);
export const HEAD_SHA = "b".repeat(40);
export const uuid = (n: number) => `5f0c7a52-6f0e-4c6e-9b8b-0d7f0b8f1a${String(n).padStart(2, "0")}`;
export const SPEC_ID = uuid(1);
export const SESSION_ID = uuid(99);
// A spec ticket as voice.ts refers to it: SPEC-n and its Linear url.
export const specRef = (n: number) => ({ identifier: `SPEC-${n}`, url: `https://linear.app/acme/issue/SPEC-${n}` });

export const payload: Payload = {
  issueId: SPEC_ID, issueIdentifier: "SPEC-1", sessionId: SESSION_ID, requestedAt: "2026-12-01T09:59:00.000Z",
};

const REPO_LABEL = { name: "acme/app", parent: "repo" };

// SPEC-1 with SPEC-2 (ready), SPEC-3 (ready, blocked by SPEC-2) and SPEC-4 (ready).
export function specWorld() {
  const calls: string[] = [];
  const activities: (Activity & { at: number })[] = [];
  const saved: RunState[] = [];
  const timers = new Set<{ ms: number; next: number; fn: () => void; once?: true }>();
  const ticket = (n: number, o: Partial<Ticket> = {}): Ticket => ({
    id: uuid(n), identifier: `SPEC-${n}`, title: `Ticket ${n}`, description: `Do ${n}.`, url: specRef(n).url,
    branchName: `amy/spec-${n}`, delegateId: null, parent: { id: SPEC_ID, identifier: "SPEC-1", url: "", delegateId: ME, stateType: "unstarted" },
    blockers: [], state: TODO, teamStates: ALL, labels: [],
    comments: [{ id: "c1", author: "factory", authorId: ME, authorUrl: null, body: `${TRIAGE_HEADER}\n\n## Agent Brief\nDo it.`, createdAt: "2026-12-01T09:00:00.000Z" }], ...o,
  });
  const w = {
    calls, activities, saved, timers,
    plans: [] as PlanStep[][],
    summaries: [] as string[],
    links: [] as string[],
    time: T0,
    logs: [] as string[],
    fail: new Set<string>(),
    tickets: {
      [SPEC_ID]: ticket(1, { title: "The spec", description: "Build it all.", delegateId: ME, parent: null, labels: [REPO_LABEL] }),
      [uuid(2)]: ticket(2),
      [uuid(3)]: ticket(3, { blockers: [{ id: uuid(2), identifier: "SPEC-2", url: "", stateType: "unstarted" }] }),
      [uuid(4)]: ticket(4),
    } as Record<string, Ticket>,
    children: [uuid(2), uuid(3), uuid(4)], // in sort order
    session: { stopRequestedAt: null as string | null, dismissedAt: null as string | null,
      messages: [] as { from: "person" | "agent"; body: string; at: string }[], taken: [] as string[] },
    left: false,
    noteComments: {} as Record<string, { body: string; authorId: string | null }>,
    // Git: what origin holds, each local branch's trailers, and merge answers by `from`.
    remote: new Set<string>(),
    prs: {} as Record<string, Pr>,
    trailers: {} as Record<string, string[]>,
    mergeOk: {} as Record<string, boolean>,
    contains: false,
    workflowPatch: null as string | null,
    newCommits: 1,
    toDeliver: 1,
    ahead: 0, // a ticket branch's commits over origin's copy of it
    head: HEAD_SHA,
    agentInputs: [] as { kind: string; branch: string; prompt: string }[],
    agentSignal: undefined as AbortSignal | undefined,
    implement: async (): Promise<Awaited<ReturnType<ShipSpecDeps["runImplement"]>>> =>
      ({ status: "done", summary: "Built it.", checks: [] }),
    triage: async (): Promise<TriageResult> => ({ status: "ready", brief: "## Agent Brief\nDo it." }),
    review: async (): Promise<ReviewResult> => ({ findings: [] }),
    prText: { title: "Title", why: "Why.", summary: "", decisions: "", mergeDanger: "**Door:** two-way" } as PrText,
    plan: async (): Promise<Awaited<ReturnType<ShipSpecDeps["runPlan"]>>> => ({ notes: "Call it blockedOn.", holdBack: [] }),
    mergeAgent: async (): Promise<Awaited<ReturnType<ShipSpecDeps["runMerge"]>>> => ({ unmergedReason: "", checks: [] }),
    outcomes: [] as BuildOutcome[],
    dispatched: [] as Payload[],
    tokens: [] as (string | undefined)[],
    prArgs: [] as { title: string; body: string }[],
    async advance(ms: number) {
      const end = w.time + ms;
      while (w.time < end) {
        w.time += MIN;
        for (const t of [...timers]) if (t.next <= w.time) { if (t.once) timers.delete(t); t.next += t.ms; t.fn(); }
        await new Promise((r) => setImmediate(r));
      }
    },
  };
  const name = (id: string) => w.tickets[id]?.identifier ?? id;
  const hit = (key: string, label = key) => {
    calls.push(label);
    if (w.fail.has(key)) throw new Error(`secret detail from ${key}`);
  };
  const agent = <T>(kind: string, fn: () => Promise<T>) => async (a: { branch: string; prompt: string; signal: AbortSignal }) => {
    w.agentSignal = a.signal;
    w.agentInputs.push({ kind, branch: a.branch, prompt: a.prompt });
    hit(kind, `${kind}:${a.branch}`);
    return fn();
  };
  const deps: ShipSpecDeps & { outcome: { write(o: BuildOutcome): void } } = {
    linear: {
      appUserId: async () => ME,
      getTicket: async (id) => {
        if (w.fail.has("getTicket")) throw new Error("x");
        const t = structuredClone(w.tickets[id]);
        assert.ok(t, `no ticket ${id}`);
        // Blockers and the parent are read fresh, as Linear would.
        t.blockers = t.blockers.map((b) => ({ ...b, stateType: w.tickets[b.id]?.state.type ?? b.stateType }));
        if (t.parent) {
          const p = w.tickets[t.parent.id];
          t.parent = { ...t.parent, delegateId: p.delegateId, stateType: p.state.type };
        }
        return t;
      },
      getChildren: async () => w.children.map((id, n) => {
        const t = w.tickets[id];
        return {
          id, identifier: t.identifier, url: t.url, title: t.title, branchName: t.branchName, state: t.state, teamStates: t.teamStates,
          sortOrder: n, blockers: t.blockers.map((b) => ({ ...b, stateType: w.tickets[b.id]?.state.type ?? b.stateType })),
        };
      }),
      getComment: async (id) => {
        if (w.fail.has("getComment") || !w.noteComments[id]) throw new TypeError("missing");
        return w.noteComments[id];
      },
      getSession: async () => structuredClone(w.session),
      leftStartedAfter: async (_id, since) => { assert.equal(since, payload.requestedAt); return w.left; },
      setState: async (id, stateId) => {
        hit("setState", `state:${name(id)}:${stateId}`);
        w.tickets[id].state = ALL.find((s) => s.id === stateId)!;
      },
      clearDelegate: async (id) => { hit("clearDelegate", `undelegate:${name(id)}`); w.tickets[id].delegateId = null; },
      addEyes: async (id) => hit("eyes", `eyes:${name(id)}`),
      updateComment: async () => {},
      postComment: async (id, body) => {
        hit("comment", `comment:${name(id)}`);
        w.tickets[id].comments.push({ id: "c1", author: "factory", authorId: ME, authorUrl: null, body, createdAt: new Date(w.time).toISOString() });
        const cid = `comment-${Object.keys(w.noteComments).length + 1}`;
        w.noteComments[cid] = { body, authorId: ME };
        return cid;
      },
      removeLabel: async (id, labelId) => {
        hit("removeLabel", `removeLabel:${labelId}`);
        w.tickets[id].labels = w.tickets[id].labels.filter((l) => l.id !== labelId);
      },
      addLink: async (_s, label, url) => { assert.ok(url === RUN_URL || url === PR_URL); hit("link"); w.links.push(`${label} ${url}`); },
      postActivity: async (_s, a) => { hit(a.type); activities.push({ ...a, at: w.time }); },
      postAction: async () => { if (w.fail.has("action")) throw new Error("secret"); },
      setPlan: async (_s, plan) => { if (w.fail.has("plan")) throw new Error("secret"); w.plans.push(plan); },
      setSummary: async (_s, summary) => { if (w.fail.has("summary")) throw new Error("secret"); w.summaries.push(summary); },
    },
    progress: undefined as never,
    git: {
      lookBranch: (b) => ({ exists: w.remote.has(b) || b in w.prs, pr: w.prs[b] ?? null }),
      exists: (b) => w.remote.has(b),
      prepareBranch: async (c, base) => { hit("prepare", `prepare:${c.branch}${base ? `:${base}` : ""}`); return `start:${c.branch}`; },
      head: async () => w.head,
      mergeBase: async () => BASE_SHA,
      resetBranch: async () => {},
      countCommits: async (start, b) => start === `refs/remotes/origin/${b}` ? w.ahead
        : start?.startsWith("refs/remotes/origin/") || start === null ? w.toDeliver : w.newCommits,
      push: async (b, token) => { w.tokens.push(token); hit("push", `push:${b}`); },
      workflowPatch: async () => w.workflowPatch ?? null,
      track: async (b) => { calls.push(`track:${b}`); },
      merge: async (into, from, message) => {
        hit("merge", `merge:${into}<${from}`);
        const ok = w.mergeOk[from] ?? true;
        const trailer = /Factory-Ticket: (\S+)/.exec(message);
        if (ok && trailer) (w.trailers[into] ??= []).push(trailer[1]);
        return ok;
      },
      trailers: async (b) => w.trailers[b] ?? [],
      contains: async () => w.contains,
      deleteRemote: async (b) => { hit("deleteRemote", `delete:${b}`); },
      dispatch: async (p) => { hit("dispatch"); w.dispatched.push(p); },
    },
    pr: {
      create: async ({ branch, ...a }, token) => { w.tokens.push(token); w.prArgs.push(a); hit("create", `pr:create:${branch}`); return PR_URL; },
      update: async (n, a, token) => { w.tokens.push(token); w.prArgs.push(a); hit("update", `pr:update:${n}`); return PR_URL; },
    },
    runImplement: agent("implement", () => w.implement()),
    runTriage: agent("triage", () => w.triage()),
    // Only startOrder's single-ticket route reaches this.
    runWork: agent("work", async () => ({
      result: { status: "done" as const, headline: "built", summary: "Built it.", checks: [], brief: "Brief.", decisions: [] }, sessionId: null,
    })),
    redact: (s) => s,
    lingerMs: 0,
    sleep: async () => {},
    runReview: agent("review", () => w.review()),
    runPr: agent("write-pr", async () => w.prText),
    runPlan: agent("plan", () => w.plan()),
    runMerge: agent("merge-agent", () => w.mergeAgent()),
    state: { write: (s) => { saved.push({ ...s }); calls.push(`save:${name(s.issueId)}:${s.reported}`); } },
    outcome: { write: (o) => { w.outcomes.push(o); } },
    repo: "acme/app",
    runUrl: RUN_URL,
    defaultBranch: "main",
    now: () => w.time,
    every: (ms, fn) => { const t = { ms, next: w.time + ms, fn }; timers.add(t); return () => { timers.delete(t); }; },
    log: (step) => { w.logs.push(step); },
  };
  deps.progress = createProgress({
    linear: deps.linear, sessionId: SESSION_ID, redact: (s) => s, now: () => w.time, log: deps.log,
    after: (ms, fn) => { const t = { ms, next: w.time + ms, fn, once: true as const }; timers.add(t); return () => { timers.delete(t); }; },
  });
  return { w, deps, last: () => activities.at(-1)! };
}
