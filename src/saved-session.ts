// A ticket's working Claude session, kept between jobs so a later reply resumes the same conversation
// instead of starting a new one from the ledger. The transcript holds ticket text and code, and the target repo
// can be public, so it is gzipped and sealed with AES-256-GCM under a key derived from the Linear client secret
// and the issue id, then stored as a commit on `refs/factory/sessions/<issueId>` in the target repo. Only the host
// holds the key; a sealed session from another ticket, another key, or anyone without the key fails to open.
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { SafeError } from "./safe-error.ts";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Claude's project directory for the worktree: its path with every other character turned into "-".
export const PROJECT_DIR = /^[A-Za-z0-9._-]{1,255}$/;

export const savedSessionSchema = z.object({
  sessionId: z.string().regex(SESSION_ID),
  // The branch the session worked on; a later job resumes it only on the same branch.
  branch: z.string().min(1),
  dir: z.string().regex(PROJECT_DIR),
  // The newest person message the session has read: later ones go into the resume prompt.
  readUntil: z.string().min(1),
  transcript: z.string(),
});
export type SavedSession = z.infer<typeof savedSessionSchema>;

// A sealed session above this is not kept: the next reply starts from the ledger instead.
export const SEALED_MAX = 12 * 1024 * 1024;
const VERSION = 1;

const keyFor = (secret: string, issueId: string) =>
  Buffer.from(hkdfSync("sha256", secret, "factory-saved-session", issueId, 32));

// Base64 text: version, 12-byte IV, 16-byte tag, ciphertext. The issue id is the associated data.
export function seal(secret: string, issueId: string, s: SavedSession): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret, issueId), iv);
  cipher.setAAD(Buffer.from(issueId));
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(s))), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]).toString("base64");
}

export function unseal(secret: string, issueId: string, sealed: string): SavedSession {
  try {
    const bytes = Buffer.from(sealed, "base64");
    if (bytes[0] !== VERSION) throw new Error("version");
    const decipher = createDecipheriv("aes-256-gcm", keyFor(secret, issueId), bytes.subarray(1, 13));
    decipher.setAAD(Buffer.from(issueId));
    decipher.setAuthTag(bytes.subarray(13, 29));
    const plain = Buffer.concat([decipher.update(bytes.subarray(29)), decipher.final()]);
    return savedSessionSchema.parse(JSON.parse(gunzipSync(plain).toString("utf8")));
  } catch {
    throw new SafeError("the saved session could not be opened");
  }
}

export type SessionStore = {
  load(issueId: string): Promise<SavedSession | null>;
  save(issueId: string, s: SavedSession): Promise<void>;
};

// Git runs in a bare repo of its own under the runner's temp dir, so the sealed objects never reach the
// target checkout the sandbox mounts. The token travels in env, as for a push.
export function createSessionStore(c: { tempDir: string; repo: string; serverUrl: string; token: string; secret: string }): SessionStore {
  const gitDir = join(c.tempDir, "factory-sessions.git");
  const url = `${c.serverUrl}/${c.repo}.git`;
  const basic = Buffer.from(`x-access-token:${c.token}`).toString("base64");
  const env = {
    PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "",
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${c.serverUrl}/.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_AUTHOR_NAME: "factory", GIT_AUTHOR_EMAIL: "factory@localhost",
    GIT_COMMITTER_NAME: "factory", GIT_COMMITTER_EMAIL: "factory@localhost",
  };
  // stdio is piped so nothing reaches the Actions log.
  const git = (args: string[], input = "") => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "--git-dir", gitDir, ...args], {
    cwd: c.tempDir, env, input, stdio: "pipe", timeout: 300_000, maxBuffer: 2 * SEALED_MAX,
  }).toString().trim();
  const ready = () => { if (!existsSync(gitDir)) git(["init", "-q", "--bare"]); };
  const refOf = (issueId: string) => {
    if (!SESSION_ID.test(issueId)) throw new SafeError("Invalid issue id");
    return `refs/factory/sessions/${issueId}`;
  };

  return {
    async load(issueId) {
      const ref = refOf(issueId);
      ready();
      if (git(["ls-remote", url, ref]) === "") return null;
      git(["fetch", "-q", "--no-tags", url, `+${ref}:${ref}`]);
      return unseal(c.secret, issueId, git(["cat-file", "blob", `${ref}:session`]));
    },
    async save(issueId, s) {
      const ref = refOf(issueId);
      const sealed = seal(c.secret, issueId, s);
      if (sealed.length > SEALED_MAX) throw new SafeError("the session is too large to keep");
      ready();
      const blob = git(["hash-object", "-w", "--stdin"], sealed);
      const tree = git(["mktree"], `100644 blob ${blob}\tsession\n`);
      const commit = git(["commit-tree", tree, "-m", "Saved session"]);
      git(["push", "-q", url, `+${commit}:${ref}`]);
    },
  };
}
