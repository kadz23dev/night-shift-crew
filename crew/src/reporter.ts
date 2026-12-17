import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IssueOutcome, RunState } from "./types.js";

export interface MorningReport {
  runId: string;
  startedAt: string;
  completedAt: string;
  projectKey: string;
  maxFixesPerNight: number;
  outcomes: IssueOutcome[];
  totals: {
    approvedForHumanReview: number;
    rejected: number;
    failed: number;
    skipped: number;
  };
}

function markdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\r", " ").replaceAll("\n", " ");
}

function makeReport(state: RunState, projectKey: string, maxFixesPerNight: number): MorningReport {
  const count = (status: IssueOutcome["status"]) =>
    state.outcomes.filter((outcome) => outcome.status === status).length;
  return {
    runId: state.runId,
    startedAt: state.startedAt,
    completedAt: new Date().toISOString(),
    projectKey,
    maxFixesPerNight,
    outcomes: state.outcomes,
    totals: {
      approvedForHumanReview: count("approved_for_human_review"),
      rejected: count("rejected"),
      failed: count("failed"),
      skipped: count("skipped")
    }
  };
}

function makeMarkdown(report: MorningReport): string {
  const rows = report.outcomes.map(({ issue, status, reason, branch, pullRequestUrl }) => {
    const pr = pullRequestUrl ? `[PR](${pullRequestUrl})` : "—";
    return `| ${markdownCell(issue.key)} | ${markdownCell(issue.file)}:${issue.line} | ${markdownCell(issue.rule)} | ${status} | ${markdownCell(reason ?? branch ?? "")} | ${pr} |`;
  });
  return [
    "# Night Shift Crew — Morning Report",
    "",
    `- Run: \`${report.runId}\``,
    `- Started: ${report.startedAt}`,
    `- Completed: ${report.completedAt}`,
    `- SonarQube project: \`${markdownCell(report.projectKey)}\``,
    `- Fix limit: ${report.maxFixesPerNight}`,
    "",
    "## Summary",
    "",
    `- Approved for human review: ${report.totals.approvedForHumanReview}`,
    `- Rejected by reviewer: ${report.totals.rejected}`,
    `- Failed: ${report.totals.failed}`,
    `- Skipped: ${report.totals.skipped}`,
    "",
    "## Issues",
    "",
    "| Issue | File | Rule | Result | Notes | Pull request |",
    "| --- | --- | --- | --- | --- | --- |",
    ...(rows.length > 0 ? rows : ["| — | — | — | No safe issues found | — | — |"]),
    "",
    "No changes were merged automatically.",
    ""
  ].join("\n");
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, "utf8");
  await rename(temporary, path);
}

export async function writeMorningReport(
  directory: string,
  state: RunState,
  projectKey: string,
  maxFixesPerNight: number
): Promise<MorningReport> {
  const report = makeReport(state, projectKey, maxFixesPerNight);
  await writeAtomic(
    join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`
  );
  await writeAtomic(join(directory, "report.md"), makeMarkdown(report));
  return report;
}
