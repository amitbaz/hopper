import { sessionStopped, type Linear } from "../foreman.ts";

export const LINGER_POLL_MS = 5_000;
export const MATCH_MS = 5_000; // a request's webhook time vs. its prompt activity's time

type Session = Awaited<ReturnType<Linear["getSession"]>>;

// The factory's `linger-minutes`: whole minutes from 0 to 60. A setting a person typed never fails the job:
// a fraction rounds down, out of range clamps, and an empty or unreadable value is the default, 15.
export function lingerMinutes(raw: string | undefined): number {
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isNaN(n) ? 15 : Math.min(60, Math.max(0, Math.floor(n)));
}

// Polls the session until the person replies, stops it, or `until` passes.
export async function waitForReply(o: {
  getSession(): Promise<Session>; since: string; requestedAt: string; until: number;
  now(): number; sleep(ms: number): Promise<void>;
}): Promise<{ kind: "reply"; body: string; at: string } | { kind: "stopped" } | { kind: "timeout" }> {
  while (o.now() < o.until) {
    try {
      const s = await o.getSession();
      if (sessionStopped(s, o.requestedAt)) return { kind: "stopped" };
      const m = s.messages.find((m) => m.from === "person" && Date.parse(m.at) > Date.parse(o.since));
      if (m) return { kind: "reply", body: m.body, at: m.at };
    } catch {
      // retried on the next tick
    }
    await o.sleep(LINGER_POLL_MS);
  }
  return { kind: "timeout" };
}

// A reply every linger took is marked by a REPLY_TAKEN thought; its queued job finds the mark and skips.
export function alreadyTaken(s: Pick<Session, "messages" | "taken">, requestedAt: string): boolean {
  const people = s.messages.filter((m) => m.from === "person");
  const i = people.findIndex((m) => Date.parse(m.at) >= Date.parse(requestedAt) - MATCH_MS);
  if (i < 0) return false;
  const from = Date.parse(people[i]!.at);
  const to = i + 1 < people.length ? Date.parse(people[i + 1]!.at) : Infinity;
  return s.taken.some((t) => Date.parse(t) >= from && Date.parse(t) < to);
}
