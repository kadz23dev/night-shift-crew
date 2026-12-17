import { createProviderFromModel } from "@future-agi/omega-core";
import { join } from "node:path";
import { createCrewApp, handoff } from "./handoffs.js";
import { fixIssue } from "./fixer.js";
import { GitHubClient } from "./github.js";
import { RunLogger, RunStateStore } from "./run-state.js";
import { writeMorningReport } from "./reporter.js";
import { fetchSafeIssues } from "./sonar.js";
import { Reviewer } from "./reviewer.js";
import type { CrewConfig, IssueOutcome, RunState } from "./types.js";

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

export async function runNightShift(config: CrewConfig): Promise<string> {
  const stateStore = new RunStateStore(join(config.root, "runs"));
  const { directory, state } = await stateStore.openLatestOrCreate();
  const logger = new RunLogger(directory);

  try {
    await logger.step("cycle.start-or-resume", "crew", null, async () => state.runId);
    const { app, reviewer } = await logger.step(
      "crew.initialize-agents-and-clients",
      "crew",
      null,
      async () => {
        const github = new GitHubClient(config);
        const omegaApp = createCrewApp(createProviderFromModel(config.omegaModel));
        return {
          app: omegaApp,
          reviewer: new Reviewer(config, github, logger)
        };
      }
    );

    if (state.phase === "scouting") {
      const ranked = await logger.step(
        "scout.fetch-open-allowlisted-issues",
        "scout",
        null,
        () =>
          fetchSafeIssues(
            config.sonarHostUrl,
            config.sonarToken,
            config.sonarProjectKey
          )
      );
      state.issues = ranked.slice(0, config.maxFixesPerNight);
      state.phase = state.issues.length > 0 ? "fixing" : "reporting";
      await saveState(
        stateStore,
        logger,
        directory,
        state,
        "crew.save-scout-results"
      );
    }

    while (state.nextIssueIndex < state.issues.length) {
      const issue = state.issues[state.nextIssueIndex];
      state.phase = "fixing";
      await saveState(
        stateStore,
        logger,
        directory,
        state,
        "crew.save-fixer-checkpoint",
        issue.key
      );

      let branch: string | undefined;
      try {
        await logger.step(
          "crew.process-issue",
          "crew",
          issue.key,
          async () => {
            await logger.step(
              "omega.handoff.scout-to-fixer",
              "scout",
              issue.key,
              () => handoff(app, "scout", "fixer", issue)
            );
            const fixed = await fixIssue(config, issue, directory, logger);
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
            await logger.step(
              "omega.handoff.fixer-to-reviewer",
              "fixer",
              issue.key,
              () =>
                handoff(app, "fixer", "reviewer", {
                  issueKey: issue.key,
                  ...fixed
                })
            );
            state.outcomes.push(
              await reviewer.review(issue, fixed.branch, fixed.commit, true)
            );
          }
        );
      } catch (error) {
        state.outcomes.push(failureOutcome(issue, error, branch));
      }

      state.nextIssueIndex += 1;
      state.phase =
        state.nextIssueIndex < state.issues.length ? "fixing" : "reporting";
      await saveState(
        stateStore,
        logger,
        directory,
        state,
        "crew.save-issue-result",
        issue.key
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
      () => handoff(app, reporterFrom, "reporter", state.outcomes)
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
