import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantText, sessionIdOf } from "../src/stream.ts";

const ID = "0b5c4e2a-7d1f-4c3e-9a8b-1f2e3d4c5b6a";
const line = (o: unknown) => JSON.stringify(o);

test("sessionIdOf reads init and result lines and ignores others", () => {
  assert.equal(sessionIdOf(line({ type: "system", subtype: "init", session_id: ID })), ID);
  assert.equal(sessionIdOf(line({ type: "result", subtype: "success", result: "done", session_id: ID })), ID);
  assert.equal(sessionIdOf(line({ type: "system", subtype: "init", session_id: 7 })), null);
  assert.equal(sessionIdOf(line({ type: "system", subtype: "init" })), null);
  assert.equal(sessionIdOf("not json"), null);
  assert.equal(sessionIdOf(`{"session_id":`), null);
  assert.equal(sessionIdOf("null"), null);
});

test("assistantText joins text blocks and skips tool_use", () => {
  const lines = [
    line({ type: "system", subtype: "init", session_id: ID }),
    line({ type: "assistant", message: { content: [{ type: "text", text: "first" }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", content: "secret file list" }] } }),
    line({ type: "assistant", message: { content: [{ type: "text", text: "<result>{\"n\":1}</result>" }] } }),
    line({ type: "result", result: "ignored", session_id: ID }),
    "garbage",
  ];
  assert.equal(assistantText(lines), "first\n<result>{\"n\":1}</result>");
  assert.equal(assistantText([]), "");
});
