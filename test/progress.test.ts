import assert from "node:assert/strict";
import { test } from "node:test";
import type { Activity, PlanStep } from "../src/agent-session.ts";
import { redactor } from "../src/diagnostics.ts";
import { CHECK_IN_AFTER_MS, LIVE_EVERY_MS, PARAMETER_MAX, createProgress, describe, toolUse } from "../src/progress.ts";
import { describeError } from "../src/safe-error.ts";
import { LIVE, RAN, stillWorking } from "../src/voice.ts";

const CLAUDE_TOKEN = "sk-ant-oat01-CLAUDETOKEN";
const assistant = (...content: object[]) => JSON.stringify({ type: "assistant", message: { content } });
const use = (name: string, input: object) => ({ type: "tool_use", name, input });
const tick = () => new Promise((r) => setImmediate(r));

function world(o: { fail?: boolean; prefix?: string } = {}) {
  const w = {
    time: 0,
    activities: [] as Activity[],
    actions: [] as { action: string; parameter: string; result?: string; ephemeral?: boolean; at: number }[],
    plans: [] as PlanStep[][],
    summaries: [] as string[],
    links: [] as string[],
    logs: [] as string[],
    timers: [] as { at: number; fn: () => void }[],
  };
  const fail = (what: string) => { if (o.fail) throw new Error(`HTTP 500 ${what}`); };
  const p = createProgress({
    linear: {
      postActivity: async (_s, a) => { fail(a.body); w.activities.push(a); },
      postAction: async (_s, a) => { fail(a.parameter); w.actions.push({ ...a, at: w.time }); },
      setPlan: async (_s, plan) => { fail(JSON.stringify(plan)); w.plans.push(plan); },
      setSummary: async (_s, s) => { fail(s); w.summaries.push(s); },
      addLink: async (_s, label, url) => { fail(url); w.links.push(`${label} ${url}`); },
    },
    sessionId: "s",
    redact: redactor([CLAUDE_TOKEN, "lin_secret_LINEAR"]),
    now: () => w.time,
    after: (ms, fn) => {
      const t = { at: w.time + ms, fn };
      w.timers.push(t);
      return () => { w.timers = w.timers.filter((x) => x !== t); };
    },
    log: (step, err) => w.logs.push(err === undefined ? step : `${step} failed: ${describeError(err)}`),
    prefix: o.prefix,
  });
  // Moves the clock in 1-second steps, firing timers as they come due.
  const advance = async (ms: number) => {
    const end = w.time + ms;
    while (w.time < end) {
      w.time += 1_000;
      for (const t of w.timers.filter((t) => t.at <= w.time)) {
        w.timers = w.timers.filter((x) => x !== t);
        t.fn();
      }
      await tick();
    }
  };
  return { w, p, advance };
}

test("toolUse reads the latest tool call of an assistant line and ignores anything else", () => {
  assert.deepEqual(toolUse(assistant({ type: "text", text: "hi" }, use("Read", { file_path: "a" }), use("Bash", { command: "ls" }))),
    { name: "Bash", input: { command: "ls" } });
  assert.equal(toolUse(JSON.stringify({ type: "user", message: { content: [use("Read", {})] } })), null);
  assert.equal(toolUse(assistant({ type: "text", text: "hi" })), null);
  assert.equal(toolUse("not json"), null);
  assert.equal(toolUse("{broken"), null);
});

test("describe: a fixed phrase per tool and the path, command or query it was given", () => {
  assert.deepEqual(describe("Read", { file_path: "src/a.ts" }), { action: LIVE.read, parameter: "src/a.ts" });
  assert.deepEqual(describe("Edit", { file_path: "src/a.ts" }), { action: LIVE.edit, parameter: "src/a.ts" });
  assert.deepEqual(describe("Write", { file_path: "src/b.ts" }), { action: LIVE.write, parameter: "src/b.ts" });
  assert.deepEqual(describe("Bash", { command: "npm test" }), { action: LIVE.run, parameter: "npm test" });
  assert.deepEqual(describe("Grep", { pattern: "parseEvent" }), { action: LIVE.search, parameter: "parseEvent" });
  assert.deepEqual(describe("Agent", { description: "Find callers" }), { action: LIVE.subagent, parameter: "Find callers" });
  assert.deepEqual(describe("TodoWrite", { todos: [] }), { action: LIVE.todo, parameter: "" });
  assert.deepEqual(describe("mcp__x__y", {}), { action: LIVE.other, parameter: "mcp__x__y" });
  assert.deepEqual(describe("Read", { file_path: 7 }), { action: LIVE.read, parameter: "" });
});

test("live line: at most one ephemeral action per 20-second window, the latest event, never a permanent tools line", async () => {
  const { w, p, advance } = world();
  for (let s = 0; s < 120; s++) {
    p.live(assistant(use("Read", { file_path: `src/${s}.ts` })));
    await tick();
    await advance(1_000);
  }
  await advance(LIVE_EVERY_MS);
  assert.ok(w.actions.length >= 6 && w.actions.length <= 7, String(w.actions.length));
  for (let i = 1; i < w.actions.length; i++) assert.ok(w.actions[i].at - w.actions[i - 1].at >= LIVE_EVERY_MS);
  assert.ok(w.actions.every((a) => a.ephemeral === true && a.action === LIVE.read));
  assert.equal(w.actions[0].parameter, "src/0.ts");
  // The trailing post carries the last event, not a queue of everything in its window.
  assert.equal(w.actions.at(-1)!.parameter, "src/119.ts");
  assert.equal(w.activities.length, 0);
});

test("live line: the Claude token is redacted and a long parameter is capped", async () => {
  const { w, p, advance } = world();
  p.live(assistant(use("Bash", { command: `curl -H "x: ${CLAUDE_TOKEN}"\n  https://x` })));
  await advance(LIVE_EVERY_MS);
  p.live(assistant(use("Bash", { command: `${"x".repeat(PARAMETER_MAX - 5)}${CLAUDE_TOKEN}${"y".repeat(500)}` })));
  await advance(LIVE_EVERY_MS);
  assert.equal(w.actions[0].parameter, 'curl -H "x: [redacted]" https://x');
  assert.equal(w.actions[1].parameter, `${"x".repeat(PARAMETER_MAX - 5)}[reda…`);
  assert.ok(!JSON.stringify(w.actions).includes("CLAUDETOKEN"));
});

test("live line: a builder's lines name its ticket", async () => {
  const { w, p } = world({ prefix: "SPEC-2: " });
  p.live(assistant(use("Read", { file_path: "a" })));
  await p.milestone("Done.");
  assert.deepEqual(w.actions.map((a) => a.action), [`SPEC-2: ${LIVE.read}`]);
  assert.deepEqual(w.activities, [{ type: "response", body: "SPEC-2: Done." }]);
});

test("quiet() drops a waiting live line", async () => {
  const { w, p, advance } = world();
  p.live(assistant(use("Read", { file_path: "a" })));
  p.live(assistant(use("Read", { file_path: "b" })));
  p.quiet();
  await advance(LIVE_EVERY_MS * 2);
  assert.deepEqual(w.actions.map((a) => a.parameter), ["a"]);
  assert.equal(w.timers.length, 0);
});

test("check-in: only after 20 minutes with no post of any kind, the live line included", async () => {
  const { w, p, advance } = world({ prefix: "SPEC-2: " });
  await advance(CHECK_IN_AFTER_MS - 1_000);
  p.checkIn(19);
  assert.equal(w.activities.length, 0);
  p.live(assistant(use("Read", { file_path: "a" })));
  await advance(CHECK_IN_AFTER_MS - 1_000);
  p.checkIn(39);
  assert.equal(w.activities.length, 0);
  await advance(1_000);
  p.checkIn(40);
  p.checkIn(40);
  await tick();
  assert.deepEqual(w.activities, [{ type: "thought", body: `SPEC-2: ${stillWorking(40)}`, ephemeral: true }]);
});

test("checklist: the whole array on every change, nothing sent when nothing changed, end() cancels what is left", async () => {
  const { w, p } = world();
  await p.plan([{ content: "A", status: "inProgress" }, { content: "B", status: "pending" }, { content: "C", status: "pending" }]);
  await p.step("A", "completed");
  await p.step("A", "completed");
  await p.step("Z", "completed");
  await p.end();
  await p.end();
  assert.deepEqual(w.plans, [
    [{ content: "A", status: "inProgress" }, { content: "B", status: "pending" }, { content: "C", status: "pending" }],
    [{ content: "A", status: "completed" }, { content: "B", status: "pending" }, { content: "C", status: "pending" }],
    [{ content: "A", status: "completed" }, { content: "B", status: "canceled" }, { content: "C", status: "canceled" }],
  ]);
});

test("checklist: without plan(), step() and end() write nothing, as in a spec builder", async () => {
  const { w, p } = world();
  await p.step("Triage", "completed");
  await p.end();
  assert.deepEqual(w.plans, []);
});

test("summary: whitespace folded, capped at 255", async () => {
  const { w, p } = world();
  await p.summary("  Add\n it  ");
  await p.summary("x".repeat(300));
  await p.summary("   ");
  assert.deepEqual(w.summaries.map((s) => s.length), [6, 255]);
  assert.equal(w.summaries[0], "Add it");
});

test("a rejecting Linear never throws, never waits, and logs fixed step names: awaited calls now, background ones on report()", async () => {
  const { w, p, advance } = world({ fail: true });
  await p.plan([{ content: "A", status: "pending" }]);
  await p.step("A", "completed");
  await p.milestone("M");
  await p.thought("T");
  await p.link("Pull request", "https://x");
  await p.summary("S");
  p.live(assistant(use("Read", { file_path: CLAUDE_TOKEN })));
  await advance(CHECK_IN_AFTER_MS);
  p.checkIn(20);
  await tick();
  assert.deepEqual(w.logs, [
    "updating the checklist failed: Error", "updating the checklist failed: Error", "posting a milestone failed: Error",
    "posting progress failed: Error", "adding a link failed: Error", "setting the summary failed: Error",
  ]);
  p.report();
  p.report();
  assert.deepEqual(w.logs.slice(6), ["posting the live line failed: Error", "posting a check-in failed: Error"]);
});

test("a live line or check-in that never answers holds up nothing the run awaits", async () => {
  const { w, advance } = world();
  const hang = () => new Promise<void>(() => {});
  const q = createProgress({
    linear: {
      postAction: hang,
      postActivity: async (_s, a) => { if (a.ephemeral) return hang(); w.activities.push(a); },
      setPlan: async (_s, plan) => { w.plans.push(plan); },
      setSummary: async () => {},
      addLink: async () => {},
    },
    sessionId: "s", redact: (s) => s, now: () => w.time, after: () => () => {}, log: () => {},
  });
  q.live(assistant(use("Read", { file_path: "a" })));
  await advance(CHECK_IN_AFTER_MS);
  q.checkIn(20);
  await q.plan([{ content: "A", status: "pending" }]);
  await q.milestone("Done.");
  assert.equal(w.plans.length, 1);
  assert.deepEqual(w.activities, [{ type: "response", body: "Done." }]);
});

const todos = (...t: { content: string; status: string; activeForm?: string }[]) =>
  assistant(use("TodoWrite", { todos: t.map((x) => ({ activeForm: x.content, ...x })) }));
const TODOS = todos(
  { content: "Add shout", status: "completed" },
  { content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
);

test("TodoWrite becomes the plan's steps, followed by the tail", async () => {
  const { w, p, advance } = world();
  p.followTodos();
  await p.tail([{ content: "You decide: x", status: "inProgress" }]);
  p.live(TODOS);
  await advance(1_000);
  assert.deepEqual(w.plans.at(-1), [
    { content: "Add shout", status: "completed" },
    { content: "Write tests", status: "inProgress" },
    { content: "You decide: x", status: "inProgress" },
  ]);
  assert.deepEqual(w.actions, []);
});

test("the headline follows the in-progress to-do once the agent has edited a file", async () => {
  const { w, p, advance } = world();
  p.followTodos();
  // Reading, triaging or discussing: the to-dos fill the plan but never say "Building".
  p.live(TODOS);
  p.live(assistant(use("Read", { file_path: "a" })));
  await advance(1_000);
  assert.deepEqual(w.summaries, []);
  // The first edit shows the to-do in progress; a repeat is not resent.
  p.live(assistant(use("Edit", { file_path: "a" })));
  p.live(TODOS);
  p.live(todos({ content: "Run checks", status: "in_progress", activeForm: "Running checks" }));
  await advance(1_000);
  assert.deepEqual(w.summaries, ["Building: writing tests", "Building: running checks"]);
});

test("a step longer than 120 characters is cut and a secret in it is redacted; backticks are removed", async () => {
  const { w, p, advance } = world();
  p.followTodos();
  p.live(todos(
    { content: `${"a".repeat(130)} ${CLAUDE_TOKEN}`, status: "pending" },
    { content: `x ${CLAUDE_TOKEN}`, status: "pending" },
    { content: "Add `shout()` to `src/greet.ts`", status: "pending" },
  ));
  await advance(1_000);
  const plan = w.plans.at(-1)!;
  assert.equal(plan[0].content.length, 120);
  assert.ok(plan[0].content.endsWith("…"));
  assert.ok(!JSON.stringify(plan).includes("CLAUDETOKEN"));
  assert.equal(plan[2].content, "Add shout() to src/greet.ts");
});

test("no TodoWrite: plan holds only the tail", async () => {
  const { w, p } = world();
  p.followTodos();
  await p.tail([{ content: "Review: `x`", status: "pending" }]);
  assert.deepEqual(w.plans, [[{ content: "Review: x", status: "pending" }]]);
});

test("headline is capped at 80 characters and not resent when unchanged", async () => {
  const { w, p } = world();
  await p.headline("x".repeat(100));
  await p.headline("x".repeat(100));
  await p.headline("Stopped `now`");
  assert.deepEqual(w.summaries, [`${"x".repeat(79)}…`, "Stopped now"]);
});

test("onFirstWrite fires once for the first Edit and never for Read", () => {
  const { p } = world();
  let n = 0;
  p.onFirstWrite(() => n++);
  p.live(assistant(use("Read", { file_path: "a" })));
  assert.equal(n, 0);
  p.live(assistant(use("Edit", { file_path: "a" })));
  p.live(assistant(use("Write", { file_path: "b" })));
  assert.equal(n, 1);
});

test("without followTodos, TodoWrite changes nothing", async () => {
  const { w, p, advance } = world();
  p.live(TODOS);
  await advance(1_000);
  assert.deepEqual(w.plans, []);
  assert.deepEqual(w.summaries, []);
});

test("ran posts each check as a permanent row with its result, redacted, in order", async () => {
  const { w, p } = world();
  await p.ran([{ command: `npm test ${CLAUDE_TOKEN}`, result: "41 passed" }, { command: "npm run\ntypecheck", result: `clean ${CLAUDE_TOKEN}` }]);
  assert.deepEqual(w.actions.map(({ at: _, ...a }) => a), [
    { action: RAN, parameter: "npm test [redacted]", result: "41 passed" },
    { action: RAN, parameter: "npm run typecheck", result: "clean [redacted]" },
  ]);
});

test("ran: a failed post is logged by step name and the rest still go", async () => {
  const { w, p } = world({ fail: true });
  await p.ran([{ command: "npm test", result: "41 passed" }]);
  p.report();
  assert.deepEqual(w.logs, ["posting a check failed: Error"]);
});
