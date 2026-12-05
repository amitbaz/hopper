import { test } from "node:test";
import assert from "node:assert/strict";
import { LINGER_POLL_MS, alreadyTaken, lingerMinutes, waitForReply } from "../../src/lines/linger.ts";

type Msg = { from: "person" | "agent"; body: string; at: string };
const person = (at: string, body = "b"): Msg => ({ from: "person", body, at });
const T = (s: number) => new Date(Date.UTC(2026, 11, 5, 10, 0, s)).toISOString();
const session = (o: { messages?: Msg[]; taken?: string[]; stopRequestedAt?: string | null; dismissedAt?: string | null } = {}) =>
  ({ messages: [], taken: [], stopRequestedAt: null, dismissedAt: null, ...o });

function clock(start = 0) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

test("waitForReply returns the first reply after since and ignores older messages", async () => {
  const c = clock();
  let polls = 0;
  const r = await waitForReply({
    ...c, since: T(10), requestedAt: T(0), until: 60_000,
    getSession: async () => session({
      messages: polls++ < 2 ? [person(T(5), "old")] : [person(T(5), "old"), person(T(20), "yes"), person(T(30), "later")],
    }),
  });
  assert.deepEqual(r, { kind: "reply", body: "yes", at: T(20) });
  assert.equal(polls, 3);
});

test("waitForReply returns stopped on a stop after the request", async () => {
  const r = await waitForReply({
    ...clock(), since: T(10), requestedAt: T(0), until: 60_000,
    getSession: async () => session({ stopRequestedAt: T(3) }),
  });
  assert.deepEqual(r, { kind: "stopped" });
});

test("waitForReply times out at until", async () => {
  const c = clock();
  let polls = 0;
  const r = await waitForReply({
    ...c, since: T(10), requestedAt: T(0), until: 3 * LINGER_POLL_MS,
    getSession: async () => { polls++; return session(); },
  });
  assert.deepEqual(r, { kind: "timeout" });
  assert.equal(polls, 3);
});

test("waitForReply survives a failed poll", async () => {
  let polls = 0;
  const r = await waitForReply({
    ...clock(), since: T(10), requestedAt: T(0), until: 60_000,
    getSession: async () => {
      if (polls++ === 0) throw new Error("boom");
      return session({ messages: [person(T(20), "yes")] });
    },
  });
  assert.deepEqual(r, { kind: "reply", body: "yes", at: T(20) });
});

test("alreadyTaken is true for a reply the linger took", () => {
  assert.equal(alreadyTaken({ messages: [person(T(20))], taken: [T(21)] }, T(20)), true);
});

test("alreadyTaken is false for a reply sent while the resumed session worked", () => {
  const messages = [person(T(20)), person(T(100))];
  const taken = [T(21)];
  assert.equal(alreadyTaken({ messages, taken }, T(100)), false);
  assert.equal(alreadyTaken({ messages, taken }, T(20)), true);
});

test("alreadyTaken is true for a message a later mark followed, since a job reads every message before its mark", () => {
  const messages = [person(T(20)), person(T(30))];
  assert.equal(alreadyTaken({ messages, taken: [T(31)] }, T(20)), true);
  assert.equal(alreadyTaken({ messages, taken: [T(19)] }, T(20)), false);
});

test("alreadyTaken is false with no person message", () => {
  assert.equal(alreadyTaken({ messages: [{ from: "agent", body: "q", at: T(1) }], taken: [T(2)] }, T(1)), false);
});

test("lingerMinutes: whole minutes from 0 to 60; a fraction rounds down, out of range clamps, anything else is 15", () => {
  const cases: [string | undefined, number][] = [
    ["0", 0], ["15", 15], ["60", 60], ["7.9", 7], [" 30 ", 30], ["-5", 0], ["90", 60], ["1e3", 60],
    [undefined, 15], ["", 15], ["  ", 15], ["soon", 15], ["15m", 15],
  ];
  for (const [raw, want] of cases) assert.equal(lingerMinutes(raw), want, String(raw));
});
