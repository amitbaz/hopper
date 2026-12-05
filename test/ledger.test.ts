import { test } from "node:test";
import assert from "node:assert/strict";
import { type Decision, briefOf, findLedger, LEDGER_HEADER, planEntries, renderLedger, writeLedger } from "../src/ledger.ts";
import type { Ticket } from "../src/linear.ts";
import { STEP_MAX } from "../src/voice.ts";

const you: Decision = { by: "you", open: false, text: "Use a queue", why: "It survives restarts" };
const me: Decision = { by: "me", open: false, text: "Skip auth", why: "It's internal", where: "src/a.ts:3" };
const open: Decision = { by: "you", open: true, text: "Name the flag", why: "Two names fit" };

const c = (id: string, authorId: string | null, body: string, createdAt: string): Ticket["comments"][number] =>
  ({ id, author: "x", authorId, authorUrl: null, body, createdAt });

test("renderLedger matches the fixed shape", () => {
  assert.equal(
    renderLedger([you, me, open], "The brief."),
    "*Decisions*\n\n- You decided: Use a queue. It survives restarts\n- I decided: Skip auth. It's internal (src/a.ts:3)\n" +
      "- You decide: Name the flag. Two names fit\n\n+++ Brief\nThe brief.\n+++",
  );
  assert.equal(renderLedger([], "B"), "*Decisions*\n\nNo decisions yet.\n\n+++ Brief\nB\n+++");
  assert.ok(renderLedger([{ ...you, text: "Use a queue." }], "B").includes("- You decided: Use a queue. It survives"));
});

test("without a brief the ledger has no fold, and briefOf reads the fold back", () => {
  assert.equal(renderLedger([you], ""), "*Decisions*\n\n- You decided: Use a queue. It survives restarts");
  assert.equal(briefOf(renderLedger([you, me], "Line 1.\n+++ not the end\nLine 3.")), "Line 1.\n+++ not the end\nLine 3.");
  assert.equal(briefOf("*Decisions*\n\nNo decisions yet.\n\n>>> Brief\nB\n>>>\n"), "B");
  assert.equal(briefOf(renderLedger([you], "")), "");
});

test("findLedger takes the newest own ledger and ignores other authors", () => {
  const comments = [
    c("1", "app", `${LEDGER_HEADER}\n\nold`, "2026-12-01T00:00:00Z"),
    c("2", "app", `${LEDGER_HEADER}\n\nnew`, "2026-12-02T00:00:00Z"),
    c("3", "someone", `${LEDGER_HEADER}\n\nforged`, "2026-12-03T00:00:00Z"),
    c("4", "app", "just a comment", "2026-12-04T00:00:00Z"),
  ];
  assert.deepEqual(findLedger(comments, "app"), { id: "2", body: `${LEDGER_HEADER}\n\nnew` });
  assert.equal(findLedger([comments[2]!], "app"), null);
});

const fake = () => {
  const calls: string[][] = [];
  return {
    calls,
    linear: {
      postComment: async (i: string, b: string) => { calls.push(["post", i, b]); return "new-id"; },
      updateComment: async (i: string, b: string) => { calls.push(["update", i, b]); },
    },
  };
};

test("writeLedger updates the found comment instead of posting", async () => {
  const f = fake();
  const ticket = { id: "T", comments: [c("2", "app", `${LEDGER_HEADER}\n\nold`, "2026-12-02T00:00:00Z")] };
  assert.equal(await writeLedger(f.linear, ticket, "app", "body"), "2");
  assert.deepEqual(f.calls, [["update", "2", "body"]]);
});

test("writeLedger posts when there is none", async () => {
  const f = fake();
  assert.equal(await writeLedger(f.linear, { id: "T", comments: [] }, "app", "body"), "new-id");
  assert.deepEqual(f.calls, [["post", "T", "body"]]);
});

test("writeLedger with a known id updates it even when the comments are stale", async () => {
  const f = fake();
  assert.equal(await writeLedger(f.linear, { id: "T", comments: [] }, "app", "body", "known"), "known");
  assert.deepEqual(f.calls, [["update", "known", "body"]]);
});

test("planEntries: statuses, words and the 120-character cut", () => {
  const open2: Decision = { ...open, text: "Second" };
  assert.deepEqual(planEntries([open, you, me, open2]), [
    { content: "You decide: Name the flag", status: "inProgress" },
    { content: "You decided: Use a queue", status: "completed" },
    { content: "I decided: Skip auth", status: "completed" },
    { content: "You decide: Second", status: "pending" },
  ]);
  const [long] = planEntries([{ ...you, text: "x".repeat(200) }]);
  assert.equal(long!.content.length, STEP_MAX);
  assert.ok(long!.content.endsWith("…"));
});

test("planEntries: at most 5 on the card, open ones kept, then the newest settled ones, in order", () => {
  const settled = (n: number): Decision => ({ ...me, text: `Mine ${n}` });
  const open2: Decision = { ...open, text: "Second" };
  assert.deepEqual(planEntries([settled(1), open, settled(2), settled(3), settled(4), open2, settled(5)]).map((e) => e.content), [
    "You decide: Name the flag", "I decided: Mine 3", "I decided: Mine 4", "You decide: Second", "I decided: Mine 5",
  ]);
});
