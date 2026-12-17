import { GitHubClient, type PullRequest } from "./github.js";
import {
  getPullRequestQualityGate,
  SonarHttpError,
  type QualityGate
} from "./sonar.js";
import type { RetryObserver } from "./retry.js";
import { RunLogger } from "./run-state.js";
import type {
  CrewConfig,
  CrewIssue,
  IssueCheckpoint,
  IssueOutcome,
  IssueProgress
} from "./types.js";

const GATE_TIMEOUT_MS = 15 * 60 * 1000;
const GATE_POLL_INTERVAL_MS = 15_000;

export type GateResult = QualityGate | "TIMEOUT";

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function pollQualityGate(
  config: CrewConfig,
  pullRequestNumber: number,
  options: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    readGate?: typeof getPullRequestQualityGate;
    onRetry?: RetryObserver;
  } = {}
): Promise<GateResult> {
  const timeoutMs = options.timeoutMs ?? GATE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? GATE_POLL_INTERVAL_MS;
  const readGate =
    options.readGate ??
    ((hostUrl, token, projectKey, pullRequest, signal) =>
      getPullRequestQualityGate(
        hostUrl,
        token,
        projectKey,
        pullRequest,
        signal,
        options.onRetry
      ));
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let waitMs = pollIntervalMs;
    try {
      const status = await readGate(
        config.sonarHostUrl,
        config.sonarToken,
        config.sonarProjectKey,
        pullRequestNumber,
        AbortSignal.timeout(Math.max(1, Math.min(20_000, deadline - Date.now())))
      );
      if (status === "OK" || status === "ERROR" || status === "WARN" || status === "NONE") {
        return status;
      }
    } catch (error) {
      if (
        !(error instanceof SonarHttpError) ||
        ![404, 408, 429, 500, 502, 503, 504].includes(error.status)
      ) {
        throw error;
      }
      waitMs = Math.max(waitMs, error.retryAfterMs ?? 0);
    }

    await delay(Math.min(waitMs, Math.max(0, deadline - Date.now())));
  }
  return "TIMEOUT";
}

export class Reviewer {
  constructor(
    private readonly config: CrewConfig,
    private readonly github: GitHubClient,
    private readonly logger: RunLogger,
    private readonly onRetry?: RetryObserver
  ) {}

  async review(
    issue: CrewIssue,
    branch: string,
    commit: string,
    testsPassed: boolean,
    progress: IssueProgress | undefined,
    checkpoint: IssueCheckpoint
  ): Promise<IssueOutcome> {
    const pull = await this.logger.step(
      "reviewer.open-draft-pr",
      "reviewer",
      issue.key,
      () =>
        this.github.openDraftPullRequest({
          branch,
          issueKey: issue.key,
          file: issue.file,
          line: issue.line,
          rule: issue.rule,
          message: issue.message,
          commit
        })
    );
    if (progress?.stage !== "gate_checked") {
      await checkpoint({
        stage: "pr_opened",
        branch,
        commit,
        pullRequestNumber: pull.number,
        pullRequestUrl: pull.htmlUrl
      });
    }

    if (pull.state === "closed") {
      return this.rejected(issue, branch, pull, "An existing PR for this issue is closed.");
    }
    if (!testsPassed) {
      return this.rejectPull(
        issue,
        branch,
        pull,
        "Target-app tests or build did not pass."
      );
    }

    let gate: GateResult;
    if (progress?.stage === "gate_checked" && progress.qualityGate) {
      gate = progress.qualityGate;
      await this.logger.skip(
        "reviewer.wait-quality-gate",
        "reviewer",
        issue.key,
        "The quality-gate result was already checkpointed."
      );
    } else {
      try {
        gate = await this.logger.step(
          "reviewer.wait-quality-gate",
          "reviewer",
          issue.key,
          () =>
            pollQualityGate(this.config, pull.number, {
              onRetry: this.onRetry
            })
        );
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "Quality gate could not be verified.";
        return this.rejectPull(issue, branch, pull, reason);
      }
      await checkpoint({
        stage: "gate_checked",
        branch,
        commit,
        pullRequestNumber: pull.number,
        pullRequestUrl: pull.htmlUrl,
        qualityGate: gate
      });
    }

    if (gate !== "OK") {
      return this.rejectPull(
        issue,
        branch,
        pull,
        gate === "TIMEOUT"
          ? "Quality gate did not finish before the review timeout."
          : `SonarQube quality gate returned ${gate}.`
      );
    }

    if (pull.draft) {
      try {
        await this.logger.step(
          "reviewer.mark-human-review",
          "reviewer",
          issue.key,
          () => this.github.markReadyForHumanReview(pull.number)
        );
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "Could not mark the PR for human review.";
        return this.rejectPull(issue, branch, pull, reason);
      }
    } else {
      await this.logger.skip(
        "reviewer.mark-human-review",
        "reviewer",
        issue.key,
        "The existing PR is already ready for human review."
      );
    }

    return {
      issue,
      status: "approved_for_human_review",
      branch,
      pullRequestUrl: pull.htmlUrl
    };
  }

  private async rejectPull(
    issue: CrewIssue,
    branch: string,
    pull: PullRequest,
    reason: string
  ): Promise<IssueOutcome> {
    await this.logger.step("reviewer.close-rejected-pr", "reviewer", issue.key, async () => {
      if (pull.state === "open") await this.github.closePullRequest(pull.number);
      await this.github.comment(pull.number, `Rejected by Night Shift Crew: ${reason}`);
    });
    return this.rejected(issue, branch, pull, reason);
  }

  private rejected(
    issue: CrewIssue,
    branch: string,
    pull: PullRequest,
    reason: string
  ): IssueOutcome {
    return {
      issue,
      status: "rejected",
      reason,
      branch,
      pullRequestUrl: pull.htmlUrl
    };
  }
}
