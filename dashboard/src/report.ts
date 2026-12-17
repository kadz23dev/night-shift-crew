export type OutcomeStatus =
  | "approved_for_human_review"
  | "rejected"
  | "failed"
  | "skipped";

export interface ReportIssue {
  key: string;
  file: string;
  line: number;
  rule: string;
  message: string;
  severity: string;
}

export interface ReportOutcome {
  issue: ReportIssue;
  status: OutcomeStatus;
  reason?: string;
  branch?: string;
  pullRequestUrl?: string;
}

export interface MorningReport {
  runId: string;
  startedAt: string;
  completedAt: string;
  projectKey: string;
  maxFixesPerNight: number;
  outcomes: ReportOutcome[];
  totals: {
    approvedForHumanReview: number;
    rejected: number;
    failed: number;
    skipped: number;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function isOutcome(value: unknown): value is ReportOutcome {
  if (
    !isRecord(value) ||
    !isRecord(value.issue) ||
    (value.status !== "approved_for_human_review" &&
      value.status !== "rejected" &&
      value.status !== "failed" &&
      value.status !== "skipped")
  ) {
    return false;
  }
  const issue = value.issue;
  return (
    isText(issue.key) &&
    isText(issue.file) &&
    typeof issue.line === "number" &&
    Number.isInteger(issue.line) &&
    isText(issue.rule) &&
    isText(issue.message) &&
    isText(issue.severity) &&
    (value.reason === undefined || isText(value.reason)) &&
    (value.branch === undefined || isText(value.branch)) &&
    (value.pullRequestUrl === undefined || isText(value.pullRequestUrl))
  );
}

function isTotal(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isMorningReport(value: unknown): value is MorningReport {
  if (
    !isRecord(value) ||
    !isText(value.runId) ||
    !isText(value.startedAt) ||
    !isText(value.completedAt) ||
    !isText(value.projectKey) ||
    typeof value.maxFixesPerNight !== "number" ||
    !Number.isInteger(value.maxFixesPerNight) ||
    value.maxFixesPerNight < 1 ||
    value.maxFixesPerNight > 3 ||
    !Array.isArray(value.outcomes) ||
    !value.outcomes.every(isOutcome) ||
    !isRecord(value.totals)
  ) {
    return false;
  }
  return (
    isTotal(value.totals.approvedForHumanReview) &&
    isTotal(value.totals.rejected) &&
    isTotal(value.totals.failed) &&
    isTotal(value.totals.skipped)
  );
}

export function parseMorningReport(value: unknown): MorningReport {
  if (!isMorningReport(value)) {
    throw new Error("This file is not a valid Night Shift Crew report.json.");
  }
  return value;
}

export function safePullRequestUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      url.hostname === "github.com" &&
      /^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(url.pathname)
    ) {
      return url.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
