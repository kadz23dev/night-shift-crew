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
import type { CrewIssue, IssueOutcome, RunState } from "./types.js";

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
    outcomes: value.outcomes
  };
}

export class RunStateStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async openLatestOrCreate(): Promise<{ directory: string; state: RunState }> {
    await mkdir(this.root, { recursive: true });
    const entries = (await readdir(this.root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();

    for (const entry of entries) {
      const statePath = join(this.root, entry, "state.json");
      try {
        const state = parseState(JSON.parse(await readFile(statePath, "utf8")));
        if (state.status !== "completed") {
          const resumed: RunState = { ...state, status: "running" };
          const directory = join(this.root, entry);
          await this.save(directory, resumed);
          return { directory, state: resumed };
        }
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") continue;
        throw error;
      }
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
      outcomes: []
    };
    await this.save(directory, state);
    return { directory, state };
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
