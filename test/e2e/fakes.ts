// In-memory Linear and GitHub for the harness tests.
import type { E2eGitHub, E2eLinear, PullRequest, SessionView, WorkflowRun } from "../../src/e2e/clients.ts";
import { loadConfig } from "../../src/e2e/config.ts";
import type { Ticket } from "../../src/linear.ts";

export const REPO = "someone/dummy";
export const CALLER = ".github/workflows/factory.yml";
export const MAIN_CALLER = `jobs:\n  factory:\n    uses: someone/foreman/.github/workflows/run.yml@main\n`;

export const config = {
  ...loadConfig({
    E2E_TARGET_REPO: REPO, E2E_LINEAR_TEAM: "ENG", E2E_MARKER_LABEL: "e2e-test",
    E2E_FOREMAN: "Foreman", E2E_APP_BOT: "foreman-app[bot]",
    E2E_LINEAR_API_KEY: "lin_api_x", E2E_GITHUB_TOKEN: "ghp_x",
  }),
  pollMs: 1,
};

export function fakeGitHub(o: { lock?: { note: string; createdAt: number } } = {}) {
  const calls: string[] = [];
  const files = new Map<string, { content: string; sha: string }>([[CALLER, { content: MAIN_CALLER, sha: "s0" }]]);
  let lock = o.lock ?? null;
  let n = 0;
  const prs: PullRequest[] = [];
  const runs: WorkflowRun[] = [];
  const branches = new Set<string>();
  const logs = new Map<number, string>();
  const github: E2eGitHub = {
    async readFile(_r, path) { return files.get(path) ?? null; },
    async writeFile(_r, path, content, sha) {
      if (files.get(path)?.sha !== sha) throw new Error("sha mismatch");
      calls.push(`write ${path}`);
      files.set(path, { content, sha: `s${++n}` });
    },
    async createLock(_r, note) {
      if (lock) return false;
      calls.push("lock");
      lock = { note, createdAt: 0 };
      return true;
    },
    async readLock() { return lock; },
    async deleteLock() { calls.push("unlock"); lock = null; },
    async dispatchRuns() { return [...runs].reverse(); },
    async run(_r, id) { return runs.find((r) => r.id === id)!; },
    async cancelRun(_r, id) { calls.push(`cancel ${id}`); },
    async runLog(_r, id) { return logs.get(id) ?? ""; },
    async openPrs() { return prs; },
    async closePr(_r, number) { calls.push(`close #${number}`); prs.splice(prs.findIndex((p) => p.number === number), 1); },
    async deleteBranch(_r, branch) { calls.push(`delete branch ${branch}`); branches.delete(branch); },
    async branches(_r, prefix) { return [...branches].filter((b) => b.startsWith(prefix)); },
    async runsForSha() { return []; },
  };
  return {
    github, calls, files, prs, runs, logs, branches,
    caller: () => files.get(CALLER)!.content,
    locked: () => lock !== null,
  };
}

export const IDS = { teamId: "team", stateId: "backlog", markerLabelId: "marker", repoLabelId: "repo", foremanId: "app-user" };

export function fakeLinear() {
  const calls: string[] = [];
  const issues = new Map<string, { title: string; description: string; labelIds: string[] }>();
  let n = 0;
  const state: { view: SessionView | null } = { view: null };
  const linear: E2eLinear = {
    async resolve() { return IDS; },
    async createIssue(i) {
      const id = `issue-${++n}`;
      issues.set(id, i);
      calls.push(`create ${id} [${i.labelIds.join(",")}]`);
      return { id, identifier: `ENG-${n}`, url: `https://linear.example/ENG-${n}`, branchName: `eng-${n}-test` };
    },
    async delegate(id, user) { calls.push(`delegate ${id} ${user}`); },
    async ticket() { return {} as Ticket; },
    async deleteIssue(id) { calls.push(`delete ${id}`); issues.delete(id); },
    async session() { return state.view; },
    async replyInSession(id, body) { calls.push(`reply ${id} ${body}`); },
  };
  return { linear, calls, issues, state };
}
