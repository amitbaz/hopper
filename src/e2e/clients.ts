// What the suite needs from Linear and GitHub. The real clients are in linear-client.ts and github-client.ts;
// tests inject fakes, as the foreman's tests do.
import type { Ticket } from "../linear.ts";

// A GitHub Actions workflow run: the factory's own, or the target's CI.
export type WorkflowRun = {
  id: number; url: string; event: string;
  status: string;                // queued, in_progress, completed, ...
  conclusion: string | null;     // success, failure, action_required, ...
};

export type PullRequest = { number: number; url: string; headRef: string; headSha: string; author: string };

export type Lock = { note: string; createdAt: number };

export type E2eGitHub = {
  readFile(repo: string, path: string): Promise<{ content: string; sha: string } | null>;
  writeFile(repo: string, path: string, content: string, sha: string, message: string): Promise<void>;
  // false when the lock is already held. Atomic: the lock is a ref, and creating a ref that exists fails.
  createLock(repo: string, note: string): Promise<boolean>;
  readLock(repo: string): Promise<Lock | null>;
  deleteLock(repo: string): Promise<void>;
  // The most recent runs started by repository_dispatch, newest first.
  dispatchRuns(repo: string): Promise<WorkflowRun[]>;
  run(repo: string, id: number): Promise<WorkflowRun>;
  cancelRun(repo: string, id: number): Promise<void>;
  runLog(repo: string, id: number): Promise<string>;
  openPrs(repo: string): Promise<PullRequest[]>;
  closePr(repo: string, number: number): Promise<void>;
  deleteBranch(repo: string, branch: string): Promise<void>;
  // Branch names that start with the prefix.
  branches(repo: string, prefix: string): Promise<string[]>;
  runsForSha(repo: string, sha: string): Promise<WorkflowRun[]>;
};

// Ids the suite resolves before it touches the target, so missing labels or users fail first.
// stateId: where test tickets are created. Not Triage, which the team may default to: there the Foreman only triages.
export type LinearIds = { teamId: string; stateId: string; markerLabelId: string; repoLabelId: string; foremanId: string };

// What the Foreman's session on a ticket shows: the replies in its comment thread, and its activities (the board).
export type SessionView = {
  replies: { authorId: string | null; body: string }[];
  activities: { type: string; body: string }[]; // thought, response, elicitation, error, prompt
};

export type E2eLinear = {
  resolve(c: { linearTeam: string; markerLabel: string; repoLabel: string; foreman: string }): Promise<LinearIds>;
  createIssue(i: { teamId: string; stateId: string; title: string; description: string; labelIds: string[] }): Promise<{ id: string; identifier: string; url: string; branchName: string }>;
  delegate(issueId: string, userId: string): Promise<void>;
  ticket(issueId: string): Promise<Ticket>;
  deleteIssue(issueId: string): Promise<void>;
  // Null until the session's comment thread exists.
  session(issueId: string): Promise<SessionView | null>;
  // A comment in the session's thread: it reaches the session at once, as the Send button does.
  replyInSession(issueId: string, body: string): Promise<void>;
};
