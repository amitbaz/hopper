import { test } from "node:test";
import assert from "node:assert/strict";
import { LABELS, RECORD_MARK, latestOutcome, mergeMessage, notesComment, notesText, outcomeComment, splitRecord, withRecord } from "../../../src/lines/ship-spec/text.ts";

test("mergeMessage: subject and the Factory-Ticket trailer", () =>
  assert.equal(mergeMessage({ id: "u-1", identifier: "ENG-2", title: "Add it" }), "Merge ENG-2: Add it\n\nFactory-Ticket: u-1"));

const c = (authorId: string, body: string, minute: number) =>
  ({ id: "c1", author: "x", authorId, authorUrl: null, body, createdAt: `2026-12-01T10:0${minute}:00.000Z` });

test("latestOutcome: the newest app comment of a known kind", () => {
  const comments = [
    c("app", outcomeComment("failed", "old"), 1),
    c("app", outcomeComment("question", "Which db?\n\nSecond line."), 2),
    c("u1", outcomeComment("built", "a person wrote this"), 3),
    c("app", "**Factory: wave notes**\n\nnotes", 4),
    c("app", "**Factory: unknown**\n\nx", 5),
  ];
  assert.deepEqual(latestOutcome(comments, "app"), { kind: "question", text: "Which db?\n\nSecond line." });
  assert.deepEqual(latestOutcome(comments.slice(0, 1), "app"), { kind: "failed", text: "old" });
  assert.equal(latestOutcome(comments, "other"), null);
  assert.deepEqual(latestOutcome([c("app", outcomeComment("not merged", "conflict"), 1)], "app"), { kind: "not merged", text: "conflict" });
  assert.deepEqual(latestOutcome([c("app", outcomeComment("human", "Needs a designer."), 1)], "app"), { kind: "human", text: "Needs a designer." });
  assert.deepEqual(latestOutcome([c("app", outcomeComment("wontfix", "Rejected.\n\nNo."), 1)], "app"), { kind: "wontfix", text: "Rejected.\n\nNo." });
  // A comment written before these kinds existed still reads as a question.
  assert.deepEqual(latestOutcome([c("app", "**Factory: question**\n\nOld.", 1)], "app"), { kind: "question", text: "Old." });
});

test("outcome headers: the new style is written, both styles are read", () => {
  assert.equal(outcomeComment("human", "x"), "*Needs a person*\n\nx");
  assert.equal(LABELS.wontfix, "Won't do");
  for (const body of ["*Won't do*\n\nx", "**Factory: wontfix**\n\nx"])
    assert.deepEqual(latestOutcome([c("app", body, 1)], "app"), { kind: "wontfix", text: "x" });
  assert.equal(latestOutcome([c("app", "*Wave notes*\n\nx", 1)], "app"), null);
});

test("notes round-trip under either header, and other text is not notes", () => {
  assert.equal(notesComment("x"), "*Wave notes*\n\nx");
  assert.equal(notesText(notesComment("x")), "x");
  assert.equal(notesText("**Factory: wave notes**\n\nx"), "x");
  assert.equal(notesText(outcomeComment("built", "x")), null);
  assert.equal(notesText("*Built*\n\nx"), null);
});

test("withRecord and splitRecord round-trip", () => {
  const text = withRecord("Built it.\n\n+++ Details\nx\n+++", "**Review**\nApproved.");
  assert.equal(text, `Built it.\n\n+++ Details\nx\n+++${RECORD_MARK}**Review**\nApproved.`);
  assert.deepEqual(splitRecord(text), { summary: "Built it.\n\n+++ Details\nx\n+++", record: "**Review**\nApproved." });
  // A summary that quotes the mark splits at the last one, which the code wrote.
  assert.deepEqual(splitRecord(withRecord(`a${RECORD_MARK}b`, "r")), { summary: `a${RECORD_MARK}b`, record: "r" });
});

test("splitRecord on an old built comment: whole text is the summary, record empty", () =>
  assert.deepEqual(splitRecord("Built it.\n\nMore."), { summary: "Built it.\n\nMore.", record: "" }));
