import assert from "node:assert/strict";
import { test } from "node:test";
import { createAttachments, MAX_ATTACHMENTS } from "../src/attachments.ts";
import { SafeError } from "../src/safe-error.ts";
import type { Box } from "../src/sandbox.ts";

const A = "https://uploads.linear.app/933d1dba/cd861ec9/982b3459";
const B = "https://uploads.linear.app/933d1dba/cd861ec9/aaaa0000";

function world(o: { fail?: Set<string>; exitCode?: number } = {}) {
  const uploads: string[] = [], execs: { command: string; stdin?: string }[] = [], logs: [string, unknown][] = [];
  const box = {
    exec: async (command: string, stdin?: string) => { execs.push({ command, stdin }); return { stdout: "", stderr: "", exitCode: o.exitCode ?? 0 }; },
  } as Pick<Box, "exec"> as Box;
  const attach = createAttachments({
    upload: async (url) => {
      uploads.push(url);
      if (o.fail?.has(url)) throw new SafeError("Linear upload request failed: HTTP 401");
      return { bytes: new Uint8Array([1, 2, 3]), ext: "png" };
    },
    log: (step, err) => logs.push([step, err]),
  });
  return { attach, box, uploads, execs, logs };
}

test("a prompt without upload links is unchanged and nothing is fetched", async () => {
  const w = world();
  assert.equal(await w.attach(w.box, "no links: https://linear.app/x"), "no links: https://linear.app/x");
  assert.deepEqual([w.uploads, w.execs], [[], []]);
});

test("each linked upload is copied into the sandbox's /tmp, and the prompt lists the copies", async () => {
  const w = world();
  const out = await w.attach(w.box, `see ![](${A}) and [file](${B}) and ${A} again`);
  assert.deepEqual(w.uploads, [A, B]);
  assert.deepEqual(w.execs, [
    { command: "mkdir -p /tmp/linear-uploads && base64 -d > /tmp/linear-uploads/1.png", stdin: "AQID" },
    { command: "mkdir -p /tmp/linear-uploads && base64 -d > /tmp/linear-uploads/2.png", stdin: "AQID" },
  ]);
  assert.ok(out.startsWith(`see ![](${A}) and [file](${B}) and ${A} again\n\nATTACHMENTS\n`));
  assert.match(out, new RegExp(`- ${A}: /tmp/linear-uploads/1\\.png\n- ${B}: /tmp/linear-uploads/2\\.png$`));
});

test("a later prompt in the same job reuses the copies and fetches only new links", async () => {
  const w = world();
  await w.attach(w.box, `![](${A})`);
  const out = await w.attach(w.box, `![](${A}) ![](${B})`);
  assert.deepEqual(w.uploads, [A, B]);
  assert.match(out, /1\.png[\s\S]*2\.png/);
});

test("a failed fetch or copy is logged with a fixed step and listed as unavailable", async () => {
  const w = world({ fail: new Set([A]) });
  const out = await w.attach(w.box, `![](${A})`);
  assert.match(out, new RegExp(`- ${A}: not available, it could not be fetched`));
  assert.equal(w.logs[0][0], "copying an attachment into the sandbox");
  const c = world({ exitCode: 1 });
  assert.match(await c.attach(c.box, `![](${B})`), /not available/);
  assert.equal(c.logs[0][0], "copying an attachment into the sandbox");
});

test(`at most ${MAX_ATTACHMENTS} uploads are fetched in a job`, async () => {
  const w = world();
  const links = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, n) => `https://uploads.linear.app/o/i/${n}`);
  const out = await w.attach(w.box, links.join(" "));
  assert.equal(w.uploads.length, MAX_ATTACHMENTS);
  assert.match(out, new RegExp(`- ${links.at(-1)}: not available, past the limit of ${MAX_ATTACHMENTS} files`));
});
