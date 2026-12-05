// Claude Code's stream-json output, one JSON object per line, read the way sandcastle reads it.

const parse = (line: string): Record<string, unknown> | null => {
  if (!line.startsWith("{")) return null;
  try { return JSON.parse(line); } catch { return null; }
};

// The init and result lines both carry the session's id.
export function sessionIdOf(line: string): string | null {
  const id = parse(line)?.session_id;
  return typeof id === "string" ? id : null;
}

// What sandcastle's run() returns as stdout: the text blocks of every assistant message, subagents' too.
export function assistantText(lines: string[]): string {
  return lines.flatMap((line) => {
    const o = parse(line) as { type?: unknown; message?: { content?: unknown } } | null;
    if (o?.type !== "assistant" || !Array.isArray(o.message?.content)) return [];
    return o.message.content.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : []));
  }).join("\n");
}
