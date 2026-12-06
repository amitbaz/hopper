import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionStore, seal, unseal, type SavedSession } from "../src/saved-session.ts";

const ISSUE = "5f0c7a52-6f0e-4c6e-9b8b-0d7f0b8f1a01";
const OTHER = "5f0c7a52-6f0e-4c6e-9b8b-0d7f0b8f1a09";
const SAVED: SavedSession = {
  sessionId: "0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6",
  branch: "amy/abc-1-add-it",
  dir: "-home-runner-work-app-app-target--sandcastle-worktrees-amy-abc-1-add-it",
  readUntil: "2026-12-01T10:00:00.000Z",
  transcript: '{"type":"user","message":"the ticket says: secret plan"}\n'.repeat(50),
};

test("seal hides the transcript and unseal gives it back with the same key and ticket", () => {
  const sealed = seal("linear-secret", ISSUE, SAVED);
  assert.ok(!Buffer.from(sealed, "base64").toString("latin1").includes("secret plan"));
  assert.deepEqual(unseal("linear-secret", ISSUE, sealed), SAVED);
});

test("unseal refuses another key, another ticket and tampered bytes", () => {
  const sealed = seal("linear-secret", ISSUE, SAVED);
  assert.throws(() => unseal("other-secret", ISSUE, sealed), { name: "SafeError" });
  assert.throws(() => unseal("linear-secret", OTHER, sealed), { name: "SafeError" });
  const bytes = Buffer.from(sealed, "base64");
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => unseal("linear-secret", ISSUE, bytes.toString("base64")), { name: "SafeError" });
});

// A bare repo as the remote: file://<dir>/<repo>.git, as GitHub's https URL is built.
function remote() {
  const dir = mkdtempSync(join(tmpdir(), "saved-session-"));
  execFileSync("git", ["init", "-q", "--bare", join(dir, "app.git")]);
  const store = (secret = "linear-secret") => createSessionStore({
    tempDir: mkdtempSync(join(tmpdir(), "saved-session-tmp-")), repo: "app", serverUrl: `file://${dir}`, token: "tok", secret,
  });
  const refs = () => execFileSync("git", ["--git-dir", join(dir, "app.git"), "for-each-ref", "--format=%(refname)"]).toString().trim();
  return { store, refs };
}

test("store: nothing saved reads as null; a save is read back by a later job", async () => {
  const r = remote();
  assert.equal(await r.store().load(ISSUE), null);
  await r.store().save(ISSUE, SAVED);
  assert.equal(r.refs(), `refs/factory/sessions/${ISSUE}`);
  assert.deepEqual(await r.store().load(ISSUE), SAVED);
  assert.equal(await r.store().load(OTHER), null);
});

test("store: a second save replaces the first", async () => {
  const r = remote();
  await r.store().save(ISSUE, SAVED);
  await r.store().save(ISSUE, { ...SAVED, readUntil: "2026-12-01T11:00:00.000Z" });
  assert.equal((await r.store().load(ISSUE))?.readUntil, "2026-12-01T11:00:00.000Z");
});

test("store: a session sealed with another key does not load", async () => {
  const r = remote();
  await r.store("old-secret").save(ISSUE, SAVED);
  await assert.rejects(r.store().load(ISSUE), { name: "SafeError" });
});

test("store: an issue id that is not a UUID is refused", async () => {
  const r = remote();
  await assert.rejects(r.store().load("../../heads/main"), { name: "SafeError" });
  await assert.rejects(r.store().save("x y", SAVED), { name: "SafeError" });
});
