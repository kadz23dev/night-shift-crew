import { createProviderFromModel } from "@future-agi/omega-core";
import { join } from "node:path";
import { createCrewApp, handoff } from "./handoffs.js";
import { cleanupIssueWorkspace, fixIssue, type FixResult } from "./fixer.js";
import { GitHubClient } from "./github.js";
import { Reviewer } from "./reviewer.js";
import { formatRetryNotice, type RetryObserver } from "./retry.js";
import { RunLogger, RunStateStore, checkpointIssueProgress, nextResumeStep } from "./run-state.js";
import { writeMorningReport } from "./reporter.js";
import { fetchSafeIssues } from "./sonar.js";
import type {
  CrewConfig,
  CrewIssue,
  IssueCheckpoint,
  IssueOutcome,
  IssueProgress,
  RunState
} from "./types.js";

type CrewAgent = "scout" | "fixer" | "reviewer" | "reporter";

function logRetries(
  logger: RunLogger,
  agent: CrewAgent,
  stepId: string
): RetryObserver {
  return (notice) =>
    logger.record({
      timestamp: new Date().toISOString(),
      stepId,
      agent,
      issueKey: null,
      status: "succeeded",
      durationMs: 0,
      reason: formatRetryNotice(notice)
    });
}

export interface CycleServices {
  scout(): Promise<CrewIssue[]>;
  handoff(from: CrewAgent, to: CrewAgent, context: unknown): Promise<void>;
  fix(
    issue: CrewIssue,
    runDirectory: string,
    runId: string,
    progress: IssueProgress | undefined,
    checkpoint: IssueCheckpoint
  ): Promise<FixResult>;
  review(
    issue: CrewIssue,
    fixed: FixResult,
    progress: IssueProgress | undefined,
    checkpoint: IssueCheckpoint
  ): Promise<IssueOutcome>;
}

async function createLiveServices(
  config: CrewConfig,
  logger: RunLogger
): Promise<CycleServices> {
  const github = new GitHubClient(
    config,
    logRetries(logger, "reviewer", "reviewer.github-api-retry")
  );
  const app = createCrewApp(createProviderFromModel(config.omegaModel));
  const reviewer = new Reviewer(
    config,
    github,
    logger,
    logRetries(logger, "reviewer", "reviewer.sonar-api-retry")
  );

  return {
    scout: () =>
      fetchSafeIssues(
        config.sonarHostUrl,
        config.sonarToken,
        config.sonarProjectKey,
        undefined,
        logRetries(logger, "scout", "scout.sonar-api-retry")
      ),
    handoff: (from, to, context) => handoff(app, from, to, context),
    fix: (issue, runDirectory, runId, progress, checkpoint) =>
      fixIssue(config, issue, runDirectory, runId, logger, progress, checkpoint),
    review: (issue, fixed, progress, checkpoint) =>
      reviewer.review(
        issue,
        fixed.branch,
        fixed.commit,
        true,
        progress,
        checkpoint
      )
  };
}

async function saveState(
  store: RunStateStore,
  logger: RunLogger,
  directory: string,
  state: RunState,
  stepId: string,
  issueKey: string | null = null
): Promise<void> {
  await logger.step(stepId, "crew", issueKey, () => store.save(directory, state));
}

function failureOutcome(
  issue: RunState["issues"][number],
  error: unknown,
  branch?: string
): IssueOutcome {
  return {
    issue,
    status: "failed",
    reason: error instanceof Error ? error.message : "Unknown failure.",
    ...(branch ? { branch } : {})
  };
}

export async function runNightShift(
  config: CrewConfig,
  providedServices?: CycleServices,
  scheduleEpochId?: string
): Promise<string> {
  const stateStore = new RunStateStore(join(config.root, "runs"));
  const { directory, state, resumed, alreadyCompleted } =
    await stateStore.openLatestOrCreate(scheduleEpochId);
  const logger = new RunLogger(directory);
  if (alreadyCompleted) {
    await logger.record({
      timestamp: new Date().toISOString(),
      stepId: "cycle.schedule-epoch-already-completed",
      agent: "crew",
      issueKey: null,
      status: "skipped",
      durationMs: 0,
      reason: `Scheduled epoch ${scheduleEpochId} already has a completed cycle.`
    });
    return directory;
  }

  try {
    if (resumed) {
      const resume = nextResumeStep(state);
      const message = `RESUMED from step ${resume.step} of 9${resume.issueKey ? ` for ${resume.issueKey}` : ""}`;
      process.stdout.write(`${message}\n`);
      await logger.record({
        timestamp: new Date().toISOString(),
        stepId: "cycle.resumed",
        agent: "crew",
        issueKey: resume.issueKey,
        status: "succeeded",
        durationMs: 0,
        reason: message
      });
    }

    await logger.step("cycle.start-or-resume", "crew", null, async () => state.runId);
    const services = await logger.step(
      "crew.initialize-agents-and-clients",
      "crew",
      null,
      async () => providedServices ?? createLiveServices(config, logger)
    );

    if (state.phase === "scouting") {
      const ranked = await logger.step(
        "scout.fetch-open-allowlisted-issues",
        "scout",
        null,
        () => services.scout()
      );
      state.issues = ranked.slice(0, config.maxFixesPerNight);
      state.phase = state.issues.length > 0 ? "fixing" : "reporting";
      await saveState(
        stateStore,
        logger,
        directory,
        state,
        "checkpoint.scout-done"
      );
    }

    while (state.nextIssueIndex < state.issues.length) {
      const issue = state.issues[state.nextIssueIndex];
      const previousProgress = state.progressByIssue[issue.key];
      state.phase =
        previousProgress &&
        ["pushed", "pr_opened", "gate_checked"].includes(previousProgress.stage)
          ? "reviewing"
          : "fixing";
      await saveState(
        stateStore,
        logger,
        directory,
        state,
        "crew.save-fixer-checkpoint",
        issue.key
      );

      let branch = previousProgress?.branch;
      let outcome: IssueOutcome;
      const checkpoint: IssueCheckpoint = (progress) =>
        checkpointIssueProgress(
          stateStore,
          logger,
          directory,
          state,
          issue.key,
          progress
        );

      try {
        outcome = await logger.step(
          "crew.process-issue",
          "crew",
          issue.key,
          async () => {
            if (!previousProgress) {
              await logger.step(
                "omega.handoff.scout-to-fixer",
                "scout",
                issue.key,
                () => services.handoff("scout", "fixer", issue)
              );
            } else {
              await logger.skip(
                "omega.handoff.scout-to-fixer",
                "scout",
                issue.key,
                "Issue progress exists; resuming the existing fixer work."
              );
            }

            const fixed = await services.fix(
              issue,
              directory,
              state.runId,
              state.progressByIssue[issue.key],
              checkpoint
            );
            branch = fixed.branch;

            state.phase = "reviewing";
            await saveState(
              stateStore,
              logger,
              directory,
              state,
              "crew.save-reviewer-checkpoint",
              issue.key
            );
            if (
              !state.progressByIssue[issue.key] ||
              ["branch_created", "fixer_started", "tirion_finished", "committed", "pushed"].includes(
                state.progressByIssue[issue.key].stage
              )
            ) {
              await logger.step(
                "omega.handoff.fixer-to-reviewer",
                "fixer",
                issue.key,
                () =>
                  services.handoff("fixer", "reviewer", {
                    issueKey: issue.key,
                    ...fixed
                  })
              );
            } else {
              await logger.skip(
                "omega.handoff.fixer-to-reviewer",
                "fixer",
                issue.key,
                "Reviewer progress exists; resuming review without repeating the handoff."
              );
            }
            return services.review(
              issue,
              fixed,
              state.progressByIssue[issue.key],
              checkpoint
            );
          }
        );
      } catch (error) {
        outcome = failureOutcome(issue, error, branch);
      }

      state.outcomes = state.outcomes.filter(
        (existing) => existing.issue.key !== issue.key
      );
      state.outcomes.push(outcome);
      const progress = state.progressByIssue[issue.key];
      if (progress) {
        state.progressByIssue[issue.key] = { ...progress, stage: "completed" };
      }
      state.nextIssueIndex += 1;
      state.phase =
        state.nextIssueIndex < state.issues.length ? "fixing" : "reporting";
      await saveState(
        stateStore,
        logger,
        directory,
        state,
        "checkpoint.issue-completed",
        issue.key
      );
      await logger.step(
        "fixer.cleanup-workspace",
        "fixer",
        issue.key,
        () => cleanupIssueWorkspace(directory, issue.key)
      );
    }

    await saveState(
      stateStore,
      logger,
      directory,
      state,
      "crew.save-reporter-checkpoint"
    );
    const reporterFrom = state.issues.length === 0 ? "scout" : "reviewer";
    await logger.step(
      `omega.handoff.${reporterFrom}-to-reporter`,
      reporterFrom,
      null,
      () => services.handoff(reporterFrom, "reporter", state.outcomes)
    );
    await logger.step("reporter.write-morning-report", "reporter", null, () =>
      writeMorningReport(
        directory,
        state,
        config.sonarProjectKey,
        config.maxFixesPerNight
      )
    );

    state.status = "completed";
    state.phase = "completed";
    await saveState(
      stateStore,
      logger,
      directory,
      state,
      "crew.mark-cycle-complete"
    );
    return directory;
  } catch (error) {
    state.status = "failed";
    await stateStore.save(directory, state);
    throw error;
  }
}
