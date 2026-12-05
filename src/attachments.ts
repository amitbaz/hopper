// Files a ticket links on Linear's upload host. That host answers 401 without the app's token, which never enters
// the sandbox, so the host fetches each file and copies it into the sandbox's private /tmp, outside the repo.
// The prompt keeps the ticket text as it is and gains a list of the local copies.
import type { Upload } from "./linear.ts";
import type { Box } from "./sandbox.ts";

export const MAX_ATTACHMENTS = 10;
const DIR = "/tmp/linear-uploads";
const LINK = /https:\/\/uploads\.linear\.app\/[^\s()[\]<>"'`]+/g;

type Copy = { path: string } | { missing: string };

// One per job: a link fetched for an earlier station's prompt is reused, since /tmp lasts as long as the sandbox.
// Never throws: a link that fails is logged with a fixed step and listed as unavailable.
export function createAttachments(o: {
  upload(url: string): Promise<Upload>;
  log(step: string, err?: unknown): void;
}): (box: Box, prompt: string) => Promise<string> {
  const copies = new Map<string, Copy>();
  let fetched = 0;

  async function copy(box: Box, url: string): Promise<Copy> {
    if (fetched >= MAX_ATTACHMENTS) return { missing: `past the limit of ${MAX_ATTACHMENTS} files` };
    fetched++;
    try {
      const file = await o.upload(url);
      // The path is built here from a counter and a fixed extension: nothing from the ticket reaches the shell.
      const path = `${DIR}/${fetched}.${file.ext}`;
      const r = await box.exec(`mkdir -p ${DIR} && base64 -d > ${path}`, Buffer.from(file.bytes).toString("base64"));
      if (r.exitCode !== 0) throw new Error("the copy exited with an error");
      return { path };
    } catch (err) {
      o.log("copying an attachment into the sandbox", err);
      return { missing: "it could not be fetched" };
    }
  }

  return async (box, prompt) => {
    const links = [...new Set(prompt.match(LINK) ?? [])];
    if (!links.length) return prompt;
    for (const url of links) if (!copies.has(url)) copies.set(url, await copy(box, url));
    const lines = links.map((url) => {
      const c = copies.get(url)!;
      return `- ${url}: ${"path" in c ? c.path : `not available, ${c.missing}`}`;
    });
    return `${prompt}\n\nATTACHMENTS\nThe text above links files on uploads.linear.app, which answers 401 from this sandbox.`
      + ` Open these local copies with the Read tool instead:\n${lines.join("\n")}`;
  };
}
