import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createDiagnostics, redactor } from "../src/diagnostics.ts";
import { describeError } from "../src/safe-error.ts";
import { createJobSandbox, type Box } from "../src/sandbox.ts";

const SECRETS = { claudeToken: "sk-ant-oat01-CLAUDE", linearClientSecret: "lin_secret_LINEAR", ghToken: "ghs_GITHUBTOKEN", appId: "123" };

function world(o: { failPost?: boolean } = {}) {
  const w = { thoughts: [] as string[], logs: [] as string[] };
  const d = createDiagnostics({
    postThought: async (body) => { if (o.failPost) throw new Error(`HTTP 500 ${body}`); w.thoughts.push(body); },
    redact: redactor(Object.values(SECRETS)),
    log: (step, err) => w.logs.push(err === undefined ? step : `${step} failed: ${describeError(err)}`),
  });
  return { w, d };
}

test("redactor: every known value goes, longest first; short values stay", () => {
  const redact = redactor(["abcdefgh", "abcdefghij", "123", undefined, ""]);
  assert.equal(redact("x abcdefghij y abcdefgh z 123"), "x [redacted] y [redacted] z 123");
});

// The fake agent prints every secret into the session's evidence and into a tool name.
const station = { name: "triage", model: "m", schema: z.object({ n: z.number() }), timeoutMs: 60_000 };
const leaky = (stdout: string): Box => ({
  run: async () => ({ stdout, sessionId: null }),
  resume: async () => { throw new Error("not resumed"); },
  exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  close: async () => ({}),
});
const all = Object.values(SECRETS).filter((v) => v.length > 3).join(" ");

for (const [kind, stdout, lead] of [
  ["no tag", `${"x".repeat(5000)} ${all}`, "ended without"],
  ["bad JSON", `<result>{"n": ${all}${"x".repeat(5000)}}</result>`, "isn't one I can use"],
  ["wrong shape", `<result>{"n": "${all}"}</result>`, "isn't one I can use"],
] as const) {
  test(`a station with ${kind} posts redacted evidence, cut short, and fails as before with nothing new in the log`, async () => {
    const { w, d } = world();
    const s = createJobSandbox({ open: async () => leaky(stdout), now: () => 0, log: (step) => w.logs.push(step), evidence: d.evidence });
    await assert.rejects(s.run(station, { branch: "b", prompt: "p", signal: new AbortController().signal }), { name: "StructuredOutputError" });
    assert.equal(w.thoughts.length, 1);
    const posted = w.thoughts.join("\n");
    for (const v of Object.values(SECRETS).filter((v) => v.length > 3)) assert.ok(!posted.includes(v), `leaked ${v}`);
    assert.ok(posted.includes("[redacted]"));
    assert.ok(w.thoughts[0].includes(lead));
    assert.ok(w.thoughts[0].length < 3_300);
    assert.deepEqual(w.logs, ["creating the sandbox took 0.0s", "triage took 0.0s"]);
  });
}

test("a failed post never changes the outcome and logs a fixed step name", async () => {
  const { w, d } = world({ failPost: true });
  const s = createJobSandbox({ open: async () => leaky("no tag here"), now: () => 0, log: (step) => w.logs.push(step), evidence: d.evidence });
  await assert.rejects(s.run(station, { branch: "b", prompt: "p", signal: new AbortController().signal }), { name: "StructuredOutputError" });
  assert.deepEqual(w.logs, ["creating the sandbox took 0.0s", "triage took 0.0s", "posting diagnostics failed: Error"]);
  await d.settle();
  assert.equal(w.logs.length, 3);
});
