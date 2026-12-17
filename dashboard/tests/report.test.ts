import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMorningReport, safePullRequestUrl } from "../src/report.js";

const validReport = {
  runId: "2026-03-19T02-00-00-000Z-a1b2c3d4",
  startedAt: "2026-03-19T02:00:00.000Z",
  completedAt: "2026-03-19T03:00:00.000Z",
  projectKey: "night-shift-crew",
  maxFixesPerNight: 3,
  outcomes: [
    {
      issue: {
        key: "APP-1",
        file: "target-app/src/tasks.ts",
        line: 12,
        rule: "javascript:S1481",
        message: "Unused variable",
        severity: "MAJOR"
      },
      status: "approved_for_human_review",
      branch: "fix/APP-1",
      pullRequestUrl: "https://github.com/example/repo/pull/12"
    }
  ],
  totals: {
    approvedForHumanReview: 1,
    rejected: 0,
    failed: 0,
    skipped: 0
  }
};

test("parses a generated morning report", () => {
  const report = parseMorningReport(validReport);
  assert.equal(report.outcomes[0].issue.key, "APP-1");
  assert.equal(report.totals.approvedForHumanReview, 1);
});

test("rejects malformed reports and fix limits above the crew safety cap", () => {
  assert.throws(() => parseMorningReport({ ...validReport, outcomes: {} }));
  assert.throws(() => parseMorningReport({ ...validReport, maxFixesPerNight: 4 }));
});

test("only creates pull-request links for canonical GitHub URLs", () => {
  assert.equal(
    safePullRequestUrl("https://github.com/example/repo/pull/12"),
    "https://github.com/example/repo/pull/12"
  );
  assert.equal(
    safePullRequestUrl("https://github.com.attacker.invalid/example/repo/pull/12"),
    undefined
  );
  assert.equal(safePullRequestUrl("javascript:alert(1)"), undefined);
});
