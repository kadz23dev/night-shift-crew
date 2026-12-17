import { posix } from "node:path";
import {
  isRetryableApiError,
  parseRetryAfter,
  retryWithBackoff,
  type RetryObserver
} from "./retry.js";
import type { CrewIssue } from "./types.js";

export const ALLOWED_RULES = [
  "javascript:S1481",
  "javascript:S2259",
  "javascript:S2228",
  "javascript:S2486",
  "javascript:S6544",
  "typescript:S106",
  "typescript:S1854",
  "typescript:S2486",
  "typescript:S6544",
  "typescript:S9383",
  "common-js:DuplicatedBlocks"
] as const;
const allowedRuleSet = new Set<string>(ALLOWED_RULES);

export function isAllowedRule(rule: string): boolean {
  return allowedRuleSet.has(rule);
}

const severityOrder: Record<string, number> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  HIGH: 2,
  MEDIUM: 3,
  MINOR: 4,
  LOW: 5,
  INFO: 6
};

interface SonarIssue {
  key: string;
  component: string;
  file: string;
  line: number;
  rule: string;
  message: string;
  severity: string;
}

interface SonarSearchPage {
  issues: SonarIssue[];
  paging: {
    total: number;
    pageIndex: number;
    pageSize: number;
  };
}

export class SonarHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "SonarHttpError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssue(value: unknown, projectKey: string): SonarIssue | undefined {
  if (!isRecord(value)) return undefined;
  const key = value.key;
  const component = value.component;
  const rule = value.rule;
  const message = value.message;
  const severity = value.severity;
  const line =
    typeof value.line === "number"
      ? value.line
      : isRecord(value.textRange) && typeof value.textRange.startLine === "number"
        ? value.textRange.startLine
        : undefined;
  if (
    typeof key !== "string" ||
    typeof component !== "string" ||
    typeof rule !== "string" ||
    typeof message !== "string" ||
    typeof severity !== "string" ||
    typeof line !== "number" ||
    !Number.isInteger(line) ||
    line < 1
  ) {
    return undefined;
  }

  const prefix = `${projectKey}:`;
  const rawPath = component.startsWith(prefix)
    ? component.slice(prefix.length)
    : "";
  const file = posix.normalize(rawPath.replaceAll("\\", "/"));
  if (
    file !== rawPath.replaceAll("\\", "/") ||
    !file.startsWith("target-app/src/") ||
    posix.isAbsolute(file) ||
    !allowedRuleSet.has(rule)
  ) {
    return undefined;
  }

  return {
    key,
    component,
    file,
    line,
    rule,
    message: message.slice(0, 1200),
    severity
  };
}

export function rankIssues(issues: readonly SonarIssue[]): CrewIssue[] {
  return [...issues]
    .sort((left, right) => {
      const severity =
        (severityOrder[left.severity] ?? 99) - (severityOrder[right.severity] ?? 99);
      return (
        severity ||
        left.rule.localeCompare(right.rule) ||
        left.line - right.line ||
        left.key.localeCompare(right.key)
      );
    })
    .map((issue, index) => ({
      key: issue.key,
      file: issue.file,
      line: issue.line,
      rule: issue.rule,
      message: issue.message,
      severity: issue.severity,
      rank: index + 1
    }));
}

function parseProjectPage(value: unknown, projectKey: string): SonarSearchPage {
  if (!isRecord(value) || !Array.isArray(value.issues) || !isRecord(value.paging)) {
    throw new Error("SonarQube returned an invalid issue-search response.");
  }
  const { total, pageIndex, pageSize } = value.paging;
  if (
    typeof total !== "number" ||
    typeof pageIndex !== "number" ||
    typeof pageSize !== "number"
  ) {
    throw new Error("SonarQube returned invalid issue pagination metadata.");
  }
  return {
    issues: value.issues
      .map((issue) => parseIssue(issue, projectKey))
      .filter((issue): issue is SonarIssue => issue !== undefined),
    paging: { total, pageIndex, pageSize }
  };
}

export async function fetchSafeIssues(
  hostUrl: string,
  token: string,
  projectKey: string,
  signal?: AbortSignal,
  onRetry?: RetryObserver
): Promise<CrewIssue[]> {
  const pageSize = 100;
  const allIssues: SonarIssue[] = [];
  let pageIndex = 1;
  let total = 1;
  const authorization = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;

  while ((pageIndex - 1) * pageSize < total) {
    const url = new URL("/api/issues/search", hostUrl);
    url.search = new URLSearchParams({
      componentKeys: projectKey,
      statuses: "OPEN",
      rules: ALLOWED_RULES.join(","),
      p: String(pageIndex),
      ps: String(pageSize),
      s: "SEVERITY",
      asc: "true"
    }).toString();

    const response = await retryWithBackoff(
      async () => {
        const result = await fetch(url, {
          headers: { Authorization: authorization },
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
            : AbortSignal.timeout(20_000)
        });
        if (!result.ok) {
          throw new SonarHttpError(
            `SonarQube issue search failed with HTTP ${result.status}.`,
            result.status,
            parseRetryAfter(result.headers.get("retry-after"))
          );
        }
        return result;
      },
      {
        attempts: 5,
        baseDelayMs: 1_000,
        maxDelayMs: 30_000,
        shouldRetry: isRetryableApiError,
        retryAfterMs: (error) =>
          error instanceof SonarHttpError ? error.retryAfterMs : undefined,
        onRetry
      }
    );

    const page = parseProjectPage(await response.json(), projectKey);
    allIssues.push(...page.issues);
    total = page.paging.total;
    pageIndex += 1;
    if (page.paging.pageSize === 0 || pageIndex > 51) {
      throw new Error("SonarQube issue search exceeded the 5,000-issue safety limit.");
    }
  }

  return rankIssues(allIssues);
}

export type QualityGate = "OK" | "ERROR" | "WARN" | "NONE";

export async function getPullRequestQualityGate(
  hostUrl: string,
  token: string,
  projectKey: string,
  pullRequest: number,
  signal?: AbortSignal,
  onRetry?: RetryObserver
): Promise<QualityGate> {
  const url = new URL("/api/qualitygates/project_status", hostUrl);
  url.search = new URLSearchParams({
    projectKey,
    pullRequest: String(pullRequest)
  }).toString();
  const response = await retryWithBackoff(
    async () => {
      const result = await fetch(url, {
        headers: { Authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}` },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
          : AbortSignal.timeout(20_000)
      });
      if (!result.ok) {
        throw new SonarHttpError(
          `SonarQube quality gate request failed with HTTP ${result.status}.`,
          result.status,
          parseRetryAfter(result.headers.get("retry-after"))
        );
      }
      return result;
    },
    {
      attempts: 5,
      baseDelayMs: 1_000,
      maxDelayMs: 30_000,
      shouldRetry: isRetryableApiError,
      retryAfterMs: (error) =>
        error instanceof SonarHttpError ? error.retryAfterMs : undefined,
      onRetry
    }
  );
  const body: unknown = await response.json();
  if (!isRecord(body) || !isRecord(body.projectStatus)) {
    throw new Error("SonarQube returned an invalid quality gate response.");
  }
  const status = body.projectStatus.status;
  if (status !== "OK" && status !== "ERROR" && status !== "WARN" && status !== "NONE") {
    throw new Error("SonarQube returned an invalid quality gate status.");
  }
  return status;
}
