import { test } from "node:test";
import assert from "node:assert/strict";
import * as voice from "../src/voice.ts";
import type { ReviewEnd } from "../src/stations/review.ts";

const a = { identifier: "ENG-1", url: "https://linear.app/x/issue/ENG-1" };
const b = { identifier: "ENG-2", url: "https://linear.app/x/issue/ENG-2" };
const spec = { identifier: "ENG-0", url: "https://linear.app/x/issue/ENG-0" };
const pr = "https://github.com/o/r/pull/1";
const run = "https://github.com/o/r/actions/runs/1";

const outcomes = [{ kind: "stopped" }, { kind: "failed", reason: "It broke." }] as const;

const samples: Record<string, () => string[]> = {
  ref: () => [voice.ref(a)],
  NOT_A_TICKET: () => [voice.NOT_A_TICKET],
  cantStartYet: () => [voice.cantStartYet(["a", "b"])],
  MISSING: () => {
    const { oneRepoLabel, specBusy, blockers, ...fixed } = voice.MISSING;
    return [...Object.values(fixed), oneRepoLabel(2), specBusy(spec), blockers([a, b], spec)];
  },
  appNotInstalled: () => [voice.appNotInstalled("o/r")],
  dispatched: () => [voice.dispatched("o/r")],
  DISPATCH_FAILED: () => [voice.DISPATCH_FAILED],
  TRIAGED_IMPLEMENTING: () => [voice.TRIAGED_IMPLEMENTING],
  stillWorking: () => [voice.stillWorking(9)],
  REPLY_TAKEN: () => [voice.REPLY_TAKEN],
  REQUEST_TAKEN: () => [voice.REQUEST_TAKEN],
  BUILT_FOR_WAVE: () => [voice.BUILT_FOR_WAVE],
  SET_ASIDE_FOR_WAVE: () => [voice.SET_ASIDE_FOR_WAVE],
  SPEC_PLAN: () => [voice.SPEC_PLAN.plan(1), voice.SPEC_PLAN.build(2), voice.SPEC_PLAN.merge(3), voice.SPEC_PLAN.pr],
  LINK: () => Object.values(voice.LINK),
  LIVE: () => Object.values(voice.LIVE),
  RAN: () => [voice.RAN],
  resultEvidence: () => [voice.resultEvidence("triage", true), voice.resultEvidence("implement", false)],
  SPEC_STARTED: () => [voice.SPEC_STARTED],
  building: () => [voice.building([a, b])],
  mergedNext: () => [voice.mergedNext([a], [b]), voice.mergedNext([], [b])],
  closing: () => outcomes.map((o) => voice.closing(o, { note: "Note.", runUrl: run }).body),
  handOff: () => [voice.handOff("Fixed it.", { open: 0, prUrl: pr, ciNote: "" }), voice.handOff("Fixed it.", { decided: [{ text: "Kept it", why: "Callers use it" }], open: 2, prUrl: pr, ciNote: voice.CI_NOTE })],
  utcTime: () => [voice.utcTime(Date.parse("2026-12-01T15:10:42Z"))],
  failure: () => [voice.failure("It broke.", run), voice.failure("It broke.", run, "Nothing was merged.")],
  specBuilt: () => [voice.specBuilt([a, b], pr, ""), voice.specBuilt([a], pr, voice.CI_NOTE)],
  specAlreadyMerged: () => [voice.specAlreadyMerged(pr)],
  specStuck: () => [voice.specStuck({ setAside: [{ ticket: a, label: "Question", text: "Which one?" }], busy: [b], waiting: [spec] })],
  STOPPED_SPEC: () => [voice.STOPPED_SPEC],
  runEnded: () => [voice.runEnded(run)],
  FAILED: () => Object.values(voice.FAILED),
  PR_SETTING: () => [voice.PR_SETTING],
  CI_NOTE: () => [voice.CI_NOTE],
  WORKFLOW_NOTE: () => [voice.WORKFLOW_NOTE],
  WORKFLOW_NOTE_TOO_LARGE: () => [voice.WORKFLOW_NOTE_TOO_LARGE],
  WONTFIX_TEXT: () => Object.values(voice.WONTFIX_TEXT),
  TRIAGE_WONTFIX_HEAD: () => Object.values(voice.TRIAGE_WONTFIX_HEAD),
  REVIEW_SAID: () => [voice.REVIEW_SAID.approved(1), voice.REVIEW_SAID.approved(2), voice.REVIEW_SAID.open(1), voice.REVIEW_SAID.open(3),
    voice.REVIEW_SAID.notRun, voice.REVIEW_SAID.notRunOutOfTime, voice.REVIEW_SAID.outOfTime, voice.REVIEW_SAID.unchecked,
    voice.REVIEW_SAID.question],
  evidenceLines: () => [voice.evidenceLines(checks), voice.evidenceLines([])],
  reviewLines: () => [approved, open, notRun, lateOpen, lateNotRun, unchecked].map(voice.reviewLines),
  reviewMarkdown: () => [voice.reviewMarkdown(open)],
  recordMarkdown: () => [voice.recordMarkdown(open, checks)],
  HEADLINE_MAX: () => [String(voice.HEADLINE_MAX)],
  STEP_MAX: () => [String(voice.STEP_MAX)],
  DECISION: () => Object.values(voice.DECISION),
  DECIDE_RULE: () => [voice.DECIDE_RULE],
  TAKE_ALL: () => [voice.TAKE_ALL],
  HEADLINE: () => {
    const { building, decide, decideLater, prReady, triaged, ...fixed } = voice.HEADLINE;
    return [...Object.values(fixed), building("Adding the retry"), decide(2, "13:10 UTC"), decide(1, "13:10 UTC"), decideLater(2),
      decideLater(1), prReady("it adds the retry"), triaged("ready to build")];
  },
  decideBody: () => [voice.decideBody("Two things first.", [{ text: "Use a queue", why: "It survives restarts" }])],
  reviewStep: () => [approved, { ...approved, rounds: 2 }, open, notRun].map(voice.reviewStep),
  reviewOpenNote: () => [voice.reviewOpenNote(1), voice.reviewOpenNote(3)],
  SAFE: () => {
    const { partialPushed, waveOnSpec, ...fixed } = voice.SAFE;
    return [...Object.values(fixed), partialPushed("amy/eng-1-fix"), waveOnSpec([a, b])];
  },
};

const finding = { blocking: true, axis: "brief" as const, where: "src/a.ts:3", text: "Missing 404." };
const approved: ReviewEnd = { status: "approved", rounds: 1, open: [], notes: [] };
const open: ReviewEnd = { status: "open", rounds: 3, open: [finding], notes: [], question: "Which one?" };
const notRun: ReviewEnd = { status: "not-run", rounds: 0, open: [], notes: [] };
const lateOpen: ReviewEnd = { status: "open", rounds: 1, open: [finding], notes: [], outOfTime: true };
const lateNotRun: ReviewEnd = { ...notRun, outOfTime: true };
const unchecked: ReviewEnd = { status: "open", rounds: 1, open: [finding], notes: [], unchecked: true };
const checks = [{ command: "npm test", result: "41 passed" }];

const NEVER = ["great question", "i hope this helps", "sorry", "apolog", "happy to help", "as an ai"];

test("every export has a sample", () => assert.deepEqual(Object.keys(voice).sort(), Object.keys(samples).sort()));

for (const [name, sample] of Object.entries(samples)) {
  test(`${name} reads in the voice`, () => {
    for (const s of sample()) {
      assert.doesNotMatch(s, /\p{Extended_Pictographic}/u);
      for (const p of NEVER) assert.ok(!s.toLowerCase().includes(p), `${name} says "${p}"`);
      assert.doesNotMatch(s, /hopper/i);
      assert.doesNotMatch(s, /\bFactory\b/);
      assert.doesNotMatch(s.trim(), /^\S+\.$/);
    }
  });
}

test("a spec ticket's push failure claims only its own branch", () => {
  assert.ok(voice.FAILED.ticketPushFailed.includes("this ticket's"));
  assert.ok(!voice.FAILED.ticketPushFailed.includes("this run"));
  assert.ok(!voice.SAFE.specBranchUntouched.includes("anything"));
});

test("cantStartYet is a bullet list", () => assert.ok(voice.cantStartYet(["a", "b"]).includes("\n\n- a\n- b\n\n")));

test("a failure says what happened, then what is safe, and ends with the run link", () => {
  const body = voice.closing({ kind: "failed", reason: "R" }, { note: "N", runUrl: "https://run" }).body;
  assert.ok(body.endsWith("https://run"));
  assert.ok(body.indexOf("R") < body.indexOf("N"));
});

test("closing: stopped is a response, failed an error", () => {
  assert.deepEqual(outcomes.map((o) => voice.closing(o, { note: "", runUrl: run }).type), ["response", "error"]);
});

test("the hand-off leads with the summary, lists my decisions without reasons, and ends with the PR to review", () => {
  assert.equal(voice.handOff("Fixed it.", { open: 0, prUrl: pr, ciNote: "" }), `Fixed it.\n\nReady for review: ${pr}`);
  assert.equal(
    voice.handOff("Fixed it.", { decided: [{ text: "Kept the old name.", why: "Callers use it" }, { text: "B", why: "C" }], open: 1, prUrl: pr, ciNote: voice.CI_NOTE }),
    `Fixed it.\n\n- I decided: Kept the old name\n- I decided: B\n\n${voice.reviewOpenNote(1)}\n\n${voice.CI_NOTE}\n\nReady for review: ${pr}`,
  );
});

test("utcTime writes HH:MM UTC", () => {
  assert.equal(voice.utcTime(Date.parse("2026-12-01T09:05:59Z")), "09:05 UTC");
});

test("specStuck gives each set-aside ticket its own block", () => {
  const body = voice.specStuck({
    setAside: [{ ticket: a, label: "Question", text: "Which one?" }, { ticket: b, label: "Question", text: "Why?" }],
    busy: [], waiting: [],
  });
  assert.ok(body.includes(`**${a.url} · Question**\n\nWhich one?`));
  assert.ok(body.includes(`**${b.url} · Question**\n\nWhy?`));
});

test("building names every ticket by its url", () => {
  const body = voice.building([a, b]);
  assert.ok(body.includes(a.url) && body.includes(b.url));
});

test("the started refusal says why without naming In Review, where a new run may start", () => {
  const s = voice.MISSING.started;
  assert.ok(!s.includes("In Review"));
  assert.ok(s.includes("a run may still be going"));
  assert.ok(s.includes("by hand"));
});

test("reviewLines with a question puts the question last", () => {
  const s = voice.reviewLines(open);
  assert.ok(s.startsWith(voice.REVIEW_SAID.open(3) + "\n- `src/a.ts:3`: Missing 404."));
  assert.ok(s.endsWith(`\n\n${voice.REVIEW_SAID.question}\n\nWhich one?`));
});

test("recordMarkdown is the review, then the checks", () => {
  assert.equal(voice.recordMarkdown(approved, checks), `${voice.reviewMarkdown(approved)}\n\n**Checks**\n- \`npm test\`: 41 passed`);
});

test("the review's words hold in a PR and in a spec ticket's comment, where no PR exists yet", () => {
  for (const s of samples.REVIEW_SAID!()) {
    assert.ok(!/pull request/i.test(s), s);
    assert.ok(!s.startsWith("Review:"), s); // a "Review" heading already precedes it
  }
  assert.ok(!voice.reviewMarkdown(open).includes("**Review**\nReview"));
});

test("reviewLines says when time ran out", () => {
  assert.ok(voice.reviewLines(lateOpen).includes(`Missing 404.\n\n${voice.REVIEW_SAID.outOfTime}`));
  assert.equal(voice.reviewLines(lateNotRun), voice.REVIEW_SAID.notRunOutOfTime);
  assert.ok(!voice.reviewLines(open).includes(voice.REVIEW_SAID.outOfTime));
});

test("reviewLines says when the last fix round's commits went unchecked", () => {
  assert.ok(voice.reviewLines(unchecked).endsWith(`\n\n${voice.REVIEW_SAID.unchecked}`));
  assert.ok(!voice.reviewLines(open).includes(voice.REVIEW_SAID.unchecked));
});

test("HEADLINE frames fit 80 characters with a 40-character phrase", () => {
  const phrase = "x".repeat(40);
  for (const h of [voice.HEADLINE.building(phrase), voice.HEADLINE.prReady(phrase), voice.HEADLINE.triaged(phrase)]) {
    assert.ok(h.length <= voice.HEADLINE_MAX, h);
  }
  for (const h of [voice.HEADLINE.decide(5, "13:10 UTC"), voice.HEADLINE.decideLater(5), voice.HEADLINE.reading, voice.HEADLINE.failed]) {
    assert.ok(h.length <= voice.HEADLINE_MAX, h);
  }
});

test("HEADLINE words", () => {
  assert.equal(voice.HEADLINE.building("Adding the retry"), "Building: adding the retry");
  assert.equal(voice.HEADLINE.decide(2, "13:10 UTC"), "You decide: 2 decisions before I build. I'm here until 13:10 UTC");
  assert.equal(voice.HEADLINE.decideLater(2), "You decide: 2 decisions before I build. Reply any time");
  assert.equal(voice.HEADLINE.decide(1, "13:10 UTC"), "You decide: 1 decision before I build. I'm here until 13:10 UTC");
  assert.equal(voice.HEADLINE.prReady("it adds the retry"), "PR ready: it adds the retry");
  assert.equal(voice.HEADLINE.triaged("ready to build"), "Triaged: ready to build");
});

test("decideBody numbers the decisions and ends with the rule line", () => {
  const body = voice.decideBody("Two things first.", [{ text: "Use a queue", why: "It survives restarts" }, { text: "Skip auth", why: "It's internal" }]);
  assert.equal(body, `Two things first.\n\n1. Use a queue: It survives restarts\n2. Skip auth: It's internal\n\n${voice.DECIDE_RULE}`);
  assert.equal(voice.DECIDE_RULE, "Reply about any you want to change. The rest go with my picks.");
});

test("reviewStep for approved, approved after 2, open, not run", () => {
  assert.equal(voice.reviewStep(approved), "Review passed first round");
  assert.equal(voice.reviewStep({ ...approved, rounds: 2 }), "Review passed after 2 rounds");
  assert.equal(voice.reviewStep(open), "Review: 1 finding left open, listed in the PR");
  assert.equal(voice.reviewStep({ ...open, open: [finding, finding] }), "Review: 2 findings left open, listed in the PR");
  assert.equal(voice.reviewStep(notRun), "Review didn't run");
  assert.equal(voice.reviewOpenNote(2), "The review left 2 findings open. They're listed in the PR.");
});
