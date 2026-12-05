// A small, clear ticket: the one working session builds it with no triage note and no question. One sandbox
// (one install), Result: done, one Foreman reply in the session thread, one PR by the App with CI that ran unapproved.
import { pickStates } from "../../linear.ts";
import { assertLog, escapeRegExp } from "../log-checks.ts";
import type { Scenario, ScenarioContext } from "../suite.ts";
import type { WorkflowRun } from "../clients.ts";

const START_TIMEOUT_MS = 5 * 60_000;
const CANCEL_TIMEOUT_MS = 5 * 60_000;
const CI_PASSED = ["success", "skipped", "neutral"];

// The run pushes to the ticket's branch, or to `<branch>-N` when an earlier PR on it was closed. Linear prefixes
// the branch name per viewer (`someone/eng-1-…` for the suite, `hopper/eng-1-…` for the Foreman), so only the part
// after the last slash is compared.
const ticketPart = (branch: string) => branch.slice(branch.lastIndexOf("/") + 1);
export const onTicketBranch = (ref: string, base: string): boolean =>
  new RegExp(`^(?:.*/)?${escapeRegExp(ticketPart(base))}(?:-\\d+)?$`).test(ref);

// The ticket's PRs are closed and its branches deleted, whether or not the scenario got that far.
export async function closeTicketPrs(ctx: ScenarioContext, base: string) {
  const repo = ctx.config.targetRepo;
  for (const pr of await ctx.github.openPrs(repo))
    if (onTicketBranch(pr.headRef, base)) await ctx.github.closePr(repo, pr.number);
  for (const b of await ctx.github.branches(repo, ""))
    if (onTicketBranch(b, base)) await ctx.github.deleteBranch(repo, b);
}

// Creates a marked ticket, delegates it to the Foreman and waits for the run that starts. The ticket, its PRs and
// the run are cleaned up when the scenario ends, however it ends.
export async function startTicket(ctx: ScenarioContext, title: string, description: string) {
  const { config, ids, linear, github } = ctx;
  const repo = config.targetRepo;
  ctx.ticketText(title, description);
  const earlier = new Set((await github.dispatchRuns(repo)).map((r) => r.id));
  const issue = await linear.createIssue({ teamId: ids.teamId, stateId: ids.stateId, title, description, labelIds: [ids.markerLabelId, ids.repoLabelId] });
  ctx.trackCleanup(() => linear.deleteIssue(issue.id));
  ctx.trackCleanup(() => closeTicketPrs(ctx, issue.branchName));
  ctx.log(`created ${issue.identifier}: ${issue.url}`);

  await linear.delegate(issue.id, ids.foremanId);
  const started = await ctx.waitFor("the run to start",
    async () => (await github.dispatchRuns(repo)).find((r) => !earlier.has(r.id)), START_TIMEOUT_MS);
  ctx.recordRun(started);
  await cancelOnCleanup(ctx, started);
  ctx.log(`run started: ${started.url}`);
  return { issue, started, earlier };
}

// A cancel is asynchronous: wait for the run to end, so it cannot push or open a PR after cleanup.
export function cancelOnCleanup(ctx: ScenarioContext, run: WorkflowRun) {
  const repo = ctx.config.targetRepo;
  ctx.trackCleanup(async () => {
    if ((await ctx.github.run(repo, run.id)).status === "completed") return;
    await ctx.github.cancelRun(repo, run.id);
    await ctx.waitFor("the cancelled run to end", async () =>
      (await ctx.github.run(repo, run.id)).status === "completed" ? true : undefined, CANCEL_TIMEOUT_MS);
  });
}

// Done when every CI run has finished and no new one showed up since the last look. Returns what is wrong.
export async function checkPr(ctx: ScenarioContext, base: string): Promise<string[]> {
  const { config, github } = ctx;
  const repo = config.targetRepo;
  const problems: string[] = [];
  const prs = (await github.openPrs(repo)).filter((p) => onTicketBranch(p.headRef, base));
  if (prs.length !== 1) problems.push(`expected one open PR for the ticket, found ${prs.length}`);
  const pr = prs[0];
  if (pr) {
    ctx.recordPr(pr.url);
    if (pr.author !== config.appBot) problems.push(`PR author is ${pr.author}, not ${config.appBot}`);
    let seen = "";
    const ci = await ctx.waitFor("the PR's CI to finish", async () => {
      const runs = (await github.runsForSha(repo, pr.headSha)).filter((r) => r.event !== "repository_dispatch");
      const ids = runs.map((r) => r.id).sort().join(",");
      const settled = runs.length > 0 && runs.every((r) => r.status === "completed") && ids === seen;
      seen = ids;
      return settled ? runs : undefined;
    }, config.ciTimeoutMs);
    if (ci.some((r) => r.conclusion === "action_required")) problems.push("the PR's CI waited for approval");
    const bad = ci.filter((r) => !CI_PASSED.includes(r.conclusion ?? "")).map((r) => `${r.url} (${r.conclusion})`);
    if (bad.length > 0) problems.push(`CI did not pass: ${bad.join(", ")}`);
  }
  return problems;
}

export const singleTicket: Scenario = {
  name: "single-ticket",
  async run(ctx) {
    const { config, ids, linear, github } = ctx;
    const repo = config.targetRepo;
    const nonce = crypto.randomUUID().slice(0, 8);
    const title = `E2E check ${nonce}: add a marker file`;
    const description = [
      `Add a new file \`e2e-checks/${nonce}.txt\` at the root of the repository, containing the single line \`ok\`.`,
      "",
      "Change nothing else in the repository. No tests or documentation are needed for this change.",
    ].join("\n");
    const { issue, started } = await startTicket(ctx, title, description);
    const run = await ctx.waitFor("the run to finish", async () => {
      const r = await github.run(repo, started.id);
      return r.status === "completed" ? r : undefined;
    }, config.runTimeoutMs);

    // Every check runs, so one failure does not hide the others.
    const problems: string[] = [];
    if (run.conclusion !== "success") problems.push(`run concluded ${run.conclusion ?? "without a conclusion"}`);

    const ticket = await linear.ticket(issue.id);
    if (pickStates(ticket.teamStates).inReview?.id !== ticket.state.id) problems.push(`ticket is in ${ticket.state.name}, not In Review`);
    if (ticket.comments.some((c) => c.body.startsWith("*Triage note*"))) problems.push("the ticket has a triage note comment");
    const replies = ((await linear.session(issue.id))?.replies ?? []).filter((r) => r.authorId === ids.foremanId);
    if (replies.length !== 1) problems.push(`expected one Foreman reply in the session thread, found ${replies.length}`);

    problems.push(...await checkPr(ctx, issue.branchName));

    try {
      assertLog((await ctx.runLog()).split("\n"), { installs: 1, stations: ["work", "review", "pr"], result: "done" });
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }

    if (problems.length > 0) throw new Error(problems.join("; "));
  },
};
