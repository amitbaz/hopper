import { pickStates, type Ticket } from "./linear.ts";
import { MISSING } from "./voice.ts";

export type Label = { id?: string; name: string; parent: string | null };
export type Checkable = Pick<Ticket, "delegateId" | "state" | "teamStates" | "labels" | "parent" | "blockers">;
export type Check = { ok: true; repo: string } | { ok: false; missing: string[] };


const REPO = /^repo:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;

// Linear stores `repo:owner/name` as child `owner/name` under parent `repo`,
// so try the label name and both parent joins.
function repoOf(label: Label): string | null {
  const candidates = [
    label.name,
    label.parent && `${label.parent}:${label.name}`,
    label.parent && `${label.parent}/${label.name}`,
  ];
  for (const c of candidates) {
    const m = c && REPO.exec(c);
    if (m && m[2] !== "." && m[2] !== "..") return `${m[1]}/${m[2]}`;
  }
  return null;
}

export const reposOf = (labels: Label[]): string[] => labels.map(repoOf).filter((r): r is string => r !== null);

// One repo label, naming this repository: the rule every run applies before it writes anything.
export function forRepo(labels: Label[], repo: string): boolean {
  const repos = reposOf(labels);
  return repos.length === 1 && sameRepo(repos[0], repo);
}

export const START_STATES = ["triage", "backlog", "unstarted"];

// Only a finished run moves a ticket to In Review, so no run holds it there.
// Runs work in the first started state; if that is In Review, it is no sign of a finished run.
function restsInReview(ticket: Pick<Checkable, "state" | "teamStates">): boolean {
  const { inProgress, inReview } = pickStates(ticket.teamStates);
  return inReview !== undefined && inReview.id !== inProgress?.id && ticket.state.id === inReview.id;
}

export function checkConditions(ticket: Checkable, appUserId: string): Check {
  const missing: string[] = [];
  const delegated = ticket.delegateId === appUserId;
  const { type } = ticket.state;
  if (!delegated) missing.push(MISSING.delegate);
  if (!restsInReview(ticket)) {
    if (delegated && type === "started") missing.push(MISSING.started);
    else if (!START_STATES.includes(type)) missing.push(MISSING.state);
  }
  const repos = reposOf(ticket.labels);
  if (repos.length === 0) missing.push(MISSING.repoLabel);
  if (repos.length > 1) missing.push(MISSING.oneRepoLabel(repos.length));
  const { parent } = ticket;
  if (parent) {
    const open = ticket.blockers.filter((b) => b.stateType !== "completed" && b.stateType !== "canceled");
    if (parent.delegateId === appUserId && parent.stateType === "started")
      missing.push(MISSING.specBusy(parent));
    else if (open.length > 0)
      missing.push(MISSING.blockers(open, parent));
  }
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, repo: repos[0] };
}

export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
