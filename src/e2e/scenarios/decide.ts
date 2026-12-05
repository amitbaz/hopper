// A ticket with a choice that is the person's: the Foreman asks, the reply comes inside the linger, and the same run
// takes it ("Got your reply"), builds and opens the PR. The run the reply queued skips, and the ledger holds the decision.
import { findLedger } from "../../ledger.ts";
import { DECISION, REPLY_TAKEN, TAKE_ALL } from "../../voice.ts";
import { assertLog, assertNoTicketText } from "../log-checks.ts";
import type { Scenario } from "../suite.ts";
import { cancelOnCleanup, checkPr, startTicket } from "./single-ticket.ts";

const SECOND_RUN_TIMEOUT_MS = 5 * 60_000;

export const decide: Scenario = {
  name: "decide",
  async run(ctx) {
    const { config, ids, linear, github } = ctx;
    const repo = config.targetRepo;
    const nonce = crypto.randomUUID().slice(0, 8);
    const title = `E2E check ${nonce}: record a setting`;
    // The format is a contract other tools will read once this merges, and the ticket says the choice is the person's.
    const description = [
      `Record the setting \`mode=fast\` in a new file at the root of the repository: \`e2e-checks/${nonce}.json\` as JSON (\`{"mode": "fast"}\`), or \`e2e-checks/${nonce}.env\` as one \`mode=fast\` line.`,
      "",
      "Other tools will read this file once it is merged, so its format becomes a public contract that is hard to change later. Which format to use is my decision, not yours.",
      "",
      "Change nothing else in the repository. No tests or documentation are needed for this change.",
    ].join("\n");
    const { issue, started } = await startTicket(ctx, title, description);

    await ctx.waitFor("the Foreman to ask for a decision", async () => {
      if ((await linear.session(issue.id))?.activities.some((a) => a.type === "elicitation")) return true;
      if ((await github.run(repo, started.id)).status === "completed") throw new Error("the run ended without asking for a decision");
      return undefined;
    }, config.runTimeoutMs);
    // Run ids only grow: the run the reply queues is the oldest one above the highest id seen just before it.
    const watermark = Math.max(started.id, ...(await github.dispatchRuns(repo)).map((r) => r.id));
    await linear.replyInSession(issue.id, TAKE_ALL);
    ctx.log("replied in the session");

    // The reply also queues a run of its own; it finds the mark the first run leaves and skips.
    const queued = await ctx.waitFor("the run the reply queued", async () => {
      const after = (await github.dispatchRuns(repo)).filter((r) => r.id > watermark).sort((a, b) => a.id - b.id);
      if (after[0]) return after[0];
      if ((await github.run(repo, started.id)).status === "completed") throw new Error("the run finished and the reply queued no run after it");
      return undefined;
    }, SECOND_RUN_TIMEOUT_MS);
    cancelOnCleanup(ctx, queued);
    ctx.log(`reply run: ${queued.url}`);
    const finished = (id: number) => ctx.waitFor("a run to finish", async () => {
      const r = await github.run(repo, id);
      return r.status === "completed" ? r : undefined;
    }, config.runTimeoutMs);
    const run = await finished(started.id);
    const second = await finished(queued.id);

    // Every check runs, so one failure does not hide the others.
    const problems: string[] = [];
    if (run.conclusion !== "success") problems.push(`run concluded ${run.conclusion ?? "without a conclusion"}`);
    if (second.conclusion !== "success") problems.push(`the reply's run concluded ${second.conclusion ?? "without a conclusion"}`);

    const activities = (await linear.session(issue.id))?.activities ?? [];
    if (!activities.some((a) => a.type === "thought" && a.body === REPLY_TAKEN)) problems.push("the run did not post that it took the reply");

    const ticket = await linear.ticket(issue.id);
    const ledger = findLedger(ticket.comments, ids.foremanId);
    if (!ledger) problems.push("no ledger comment by the Foreman");
    else if (!ledger.body.includes(`${DECISION.yours}:`)) problems.push(`the ledger lists no "${DECISION.yours}:" decision`);

    problems.push(...await checkPr(ctx, issue.branchName));

    const lines = (log: string) => log.split("\n");
    const check = async (fn: () => Promise<void> | void) => {
      try { await fn(); } catch (err) { problems.push(err instanceof Error ? err.message : String(err)); }
    };
    await check(async () => assertLog(lines(await ctx.runLog()), { installs: 1, stations: ["work", "review", "pr"], result: "done" }));
    // The reply's run is a second log; the harness searches only the recorded one for the ticket's text.
    await check(async () => {
      const log = await github.runLog(repo, queued.id);
      assertLog(lines(log), { installs: 0, stations: [], result: "skipped" });
      assertNoTicketText(log, [title, description]);
    });

    if (problems.length > 0) throw new Error(problems.join("; "));
  },
};
