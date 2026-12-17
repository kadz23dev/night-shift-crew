import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile
} from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type {
  CrewIssue,
  IssueOutcome,
  IssueProgress,
  IssueStage,
  RunState
} from "./types.js";

export interface StepLog {
  timestamp: string;
  stepId: string;
  agent: string;
  issueKey: string | null;
  status: "succeeded" | "failed" | "skipped";
  durationMs: number;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIssue(value: unknown): value is CrewIssue {
  return (
    isRecord(value) &&
    typeof value.key === "string" &&
    typeof value.file === "string" &&
    Number.isInteger(value.line) &&
    typeof value.rule === "string" &&
    typeof value.message === "string" &&
    typeof value.severity === "string" &&
    Number.isInteger(value.rank)
  );
}

function isOutcome(value: unknown): value is IssueOutcome {
  return (
    isRecord(value) &&
    isIssue(value.issue) &&
    (value.status === "approved_for_human_review" ||
      value.status === "rejected" ||
      value.status === "failed" ||
      value.status === "skipped") &&
    (value.reason === undefined || typeof value.reason === "string") &&
    (value.branch === undefined || typeof value.branch === "string") &&
    (value.pullRequestUrl === undefined || typeof value.pullRequestUrl === "string")
  );
}

function isIssueProgress(value: unknown): value is IssueProgress {
  return (
    isRecord(value) &&
    (value.stage === "branch_created" ||
      value.stage === "fixer_started" ||
      value.stage === "tirion_finished" ||
      value.stage === "committed" ||
      value.stage === "pushed" ||
      value.stage === "pr_opened" ||
      value.stage === "gate_checked" ||
      value.stage === "completed") &&
    typeof value.branch === "string" &&
    (value.commit === undefined || typeof value.commit === "string") &&
    (value.pullRequestNumber === undefined ||
      (typeof value.pullRequestNumber === "number" &&
        Number.isInteger(value.pullRequestNumber))) &&
    (value.pullRequestUrl === undefined || typeof value.pullRequestUrl === "string") &&
    (value.qualityGate === undefined ||
      value.qualityGate === "OK" ||
      value.qualityGate === "ERROR" ||
      value.qualityGate === "WARN" ||
      value.qualityGate === "NONE" ||
      value.qualityGate === "TIMEOUT")
  );
}

function parseProgressMap(value: unknown): Record<string, IssueProgress> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new Error("Run state issue checkpoints are malformed; refusing to resume it.");
  }
  const progressByIssue: Record<string, IssueProgress> = {};
  for (const [issueKey, progress] of Object.entries(value)) {
    if (!isIssueProgress(progress)) {
      throw new Error("Run state issue checkpoints are malformed; refusing to resume it.");
    }
    progressByIssue[issueKey] = progress;
  }
  return progressByIssue;
}

function parseScheduleEpochIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("Run state schedule epoch IDs are malformed; refusing to resume it.");
  }
  const epochIds: string[] = [];
  for (const epochId of value) {
    if (typeof epochId !== "string") {
      throw new Error("Run state schedule epoch IDs are malformed; refusing to resume it.");
    }
    epochIds.push(epochId);
  }
  return epochIds;
}

function parseState(value: unknown): RunState {
  if (
    !isRecord(value) ||
    typeof value.runId !== "string" ||
    typeof value.startedAt !== "string" ||
    (value.status !== "running" &&
      value.status !== "completed" &&
      value.status !== "failed") ||
    (value.phase !== "scouting" &&
      value.phase !== "fixing" &&
      value.phase !== "reviewing" &&
      value.phase !== "reporting" &&
      value.phase !== "completed") ||
    typeof value.nextIssueIndex !== "number" ||
    !Number.isInteger(value.nextIssueIndex) ||
    !Array.isArray(value.issues) ||
    !value.issues.every(isIssue) ||
    !Array.isArray(value.outcomes) ||
    !value.outcomes.every(isOutcome)
  ) {
    throw new Error("Run state is malformed; refusing to resume it.");
  }
  return {
    runId: value.runId,
    startedAt: value.startedAt,
    status: value.status,
    phase: value.phase,
    nextIssueIndex: value.nextIssueIndex,
    issues: value.issues,
    outcomes: value.outcomes,
    progressByIssue: parseProgressMap(value.progressByIssue),
    scheduleEpochIds: parseScheduleEpochIds(value.scheduleEpochIds)
  };
}

const ISSUE_STAGE_ORDER: Record<IssueStage, number> = {
  branch_created: 1,
  fixer_started: 2,
  tirion_finished: 3,
  committed: 4,
  pushed: 5,
  pr_opened: 6,
  gate_checked: 7,
  completed: 8
};

export async function checkpointIssueProgress(
  store: RunStateStore,
  logger: RunLogger,
  directory: string,
  state: RunState,
  issueKey: string,
  progress: IssueProgress
): Promise<void> {
  if (!state.issues.some((issue) => issue.key === issueKey)) {
    throw new Error(`Cannot checkpoint unknown SonarQube issue ${issueKey}.`);
  }
  const previous = state.progressByIssue[issueKey];
  if (previous && ISSUE_STAGE_ORDER[progress.stage] < ISSUE_STAGE_ORDER[previous.stage]) {
    throw new Error(`Issue ${issueKey} checkpoint cannot move backwards.`);
  }
  state.progressByIssue[issueKey] = { ...previous, ...progress };
  await logger.step(
    `checkpoint.${progress.stage}`,
    "crew",
    issueKey,
    () => store.save(directory, state)
  );
}

export function nextResumeStep(state: RunState): {
  step: number;
  issueKey: string | null;
} {
  const issue = state.issues[state.nextIssueIndex];
  if (state.phase === "scouting") return { step: 1, issueKey: null };
  if (!issue) return { step: 9, issueKey: null };
  const stage = state.progressByIssue[issue.key]?.stage;
  const nextStep: Record<IssueStage, number> = {
    branch_created: 3,
    fixer_started: 4,
    tirion_finished: 5,
    committed: 6,
    pushed: 7,
    pr_opened: 8,
    gate_checked: 9,
    completed: 9
  };
  return {
    step: stage ? nextStep[stage] : 2,
    issueKey: issue.key
  };
}

export class RunStateStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async openLatestOrCreate(scheduleEpochId?: string): Promise<{
    directory: string;
    state: RunState;
    resumed: boolean;
    alreadyCompleted: boolean;
  }> {
    await mkdir(this.root, { recursive: true });
    const entries = (await readdir(this.root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();

    let latestIncomplete: { directory: string; state: RunState } | undefined;
    let matchingEpoch: { directory: string; state: RunState } | undefined;
    for (const entry of entries) {
      const statePath = join(this.root, entry, "state.json");
      try {
        const state = parseState(JSON.parse(await readFile(statePath, "utf8")));
        const directory = join(this.root, entry);
        if (scheduleEpochId && state.scheduleEpochIds.includes(scheduleEpochId)) {
          matchingEpoch = { directory, state };
          break;
        }
        if (state.status !== "completed" && !latestIncomplete) {
          latestIncomplete = { directory, state };
        }
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") continue;
        throw error;
      }
    }

    if (matchingEpoch) {
      if (matchingEpoch.state.status === "completed") {
        return {
          ...matchingEpoch,
          resumed: false,
          alreadyCompleted: true
        };
      }
      const resumed: RunState = { ...matchingEpoch.state, status: "running" };
      await this.save(matchingEpoch.directory, resumed);
      return {
        directory: matchingEpoch.directory,
        state: resumed,
        resumed: true,
        alreadyCompleted: false
      };
    }

    if (latestIncomplete) {
      const scheduleEpochIds =
        scheduleEpochId && !latestIncomplete.state.scheduleEpochIds.includes(scheduleEpochId)
          ? [...latestIncomplete.state.scheduleEpochIds, scheduleEpochId]
          : latestIncomplete.state.scheduleEpochIds;
      const resumed: RunState = {
        ...latestIncomplete.state,
        status: "running",
        scheduleEpochIds
      };
      await this.save(latestIncomplete.directory, resumed);
      return {
        directory: latestIncomplete.directory,
        state: resumed,
        resumed: true,
        alreadyCompleted: false
      };
    }

    const now = new Date();
    const runId = `${now.toISOString().replaceAll(":", "-").replace(".", "-")}-${randomUUID().slice(0, 8)}`;
    const directory = join(this.root, runId);
    await mkdir(directory, { recursive: false });
    const state: RunState = {
      runId,
      startedAt: now.toISOString(),
      status: "running",
      phase: "scouting",
      nextIssueIndex: 0,
      issues: [],
      outcomes: [],
      progressByIssue: {},
      scheduleEpochIds: scheduleEpochId ? [scheduleEpochId] : []
    };
    await this.save(directory, state);
    return { directory, state, resumed: false, alreadyCompleted: false };
  }

  async save(directory: string, state: RunState): Promise<void> {
    const target = join(directory, "state.json");
    const temporary = `${target}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(temporary, target);
  }
}

export class RunLogger {
  private readonly path: string;

  constructor(directory: string) {
    this.path = join(directory, "log.jsonl");
  }

  async record(log: StepLog): Promise<void> {
    await appendFile(this.path, `${JSON.stringify(log)}\n`, "utf8");
  }

  async skip(stepId: string, agent: string, issueKey: string, reason: string): Promise<void> {
    await this.record({
      timestamp: new Date().toISOString(),
      stepId,
      agent,
      issueKey,
      status: "skipped",
      durationMs: 0,
      reason
    });
  }

  async step<T>(
    stepId: string,
    agent: string,
    issueKey: string | null,
    operation: () => Promise<T>
  ): Promise<T> {
    const started = performance.now();
    try {
      const result = await operation();
      await this.record({
        timestamp: new Date().toISOString(),
        stepId,
        agent,
        issueKey,
        status: "succeeded",
        durationMs: Math.round(performance.now() - started)
      });
      return result;
    } catch (error) {
      await this.record({
        timestamp: new Date().toISOString(),
        stepId,
        agent,
        issueKey,
        status: "failed",
        durationMs: Math.round(performance.now() - started),
        reason: error instanceof Error ? error.message : "Unknown failure."
      });
      throw error;
    }
  }
}
