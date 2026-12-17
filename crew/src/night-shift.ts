import {
  createOmega,
  createProviderFromModel,
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  runDueOmegaDurableTaskSchedules,
  SqliteDurableRunStore,
  tool,
  type DurableRunRecord,
  type OmegaDurableTaskSchedule
} from "@future-agi/omega-core";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runNightShift } from "./cycle.js";
import { RunLogger } from "./run-state.js";
import type { CrewConfig } from "./types.js";

export const NIGHT_SHIFT_DURATION_MS = 8 * 60 * 60 * 1000;
export const CYCLE_INTERVAL_MS = 20 * 60 * 1000;
export const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;

const SCHEDULE_ID = "night-shift";
const TASK_ID = "night-shift-cycle";
const SCHEDULE_FILE = "night-shift.schedule.json";
const RUN_STORE_FILE = "night-shift-runs.sqlite";

interface ScheduleSummary {
  startedAt: string;
  endedAt: string | null;
  scheduledDurationMs: number;
  cycleIntervalMs: number;
  cyclesStarted: number;
  failedCycles: number;
  status: "running" | "completed" | "stopped" | "failed";
  heartbeatError?: string;
  failureReason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown failure.";
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, "utf8");
  await rename(temporary, path);
}

async function writeSummary(path: string, summary: ScheduleSummary): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(summary, null, 2)}\n`);
}

async function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function writeHeartbeats(logger: RunLogger, signal: AbortSignal): Promise<void> {
  let sequence = 0;
  while (!signal.aborted) {
    await wait(HEARTBEAT_INTERVAL_MS, signal);
    if (signal.aborted) return;
    sequence += 1;
    await logger.record({
      timestamp: new Date().toISOString(),
      stepId: "scheduler.heartbeat",
      agent: "scheduler",
      issueKey: null,
      status: "succeeded",
      durationMs: 0,
      reason: `Heartbeat ${sequence}: unattended night shift is active.`
    });
  }
}

function parseSchedule(value: unknown): OmegaDurableTaskSchedule {
  if (
    !isRecord(value) ||
    value.scheduleId !== SCHEDULE_ID ||
    value.taskId !== TASK_ID ||
    value.cadence !== "interval" ||
    value.intervalMs !== CYCLE_INTERVAL_MS ||
    (value.lastRunAt !== undefined && typeof value.lastRunAt !== "string")
  ) {
    throw new Error("Night Shift schedule file is malformed; refusing to run it.");
  }
  return {
    scheduleId: SCHEDULE_ID,
    taskId: TASK_ID,
    cadence: "interval",
    intervalMs: CYCLE_INTERVAL_MS,
    ...(typeof value.lastRunAt === "string" ? { lastRunAt: value.lastRunAt } : {})
  };
}

async function loadOrCreateSchedule(path: string): Promise<OmegaDurableTaskSchedule> {
  try {
    return parseSchedule(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    const schedule: OmegaDurableTaskSchedule = {
      scheduleId: SCHEDULE_ID,
      taskId: TASK_ID,
      cadence: "interval",
      intervalMs: CYCLE_INTERVAL_MS
    };
    await writeAtomic(path, `${JSON.stringify(schedule, null, 2)}\n`);
    return schedule;
  }
}

function scheduleRunRecord(
  records: readonly DurableRunRecord[],
  epochId: string
): DurableRunRecord | undefined {
  return records.find(
    (record) =>
      record.metadata?.durableTaskScheduleId === SCHEDULE_ID &&
      record.metadata.durableTaskEpochId === epochId
  );
}

function isTerminalRun(record: DurableRunRecord): boolean {
  return (
    record.status === "succeeded" ||
    record.status === "failed" ||
    record.status === "cancelled"
  );
}

function scheduledDueTime(record: DurableRunRecord): string | undefined {
  const dueState = record.metadata?.durableTaskScheduleDueState;
  if (!isRecord(dueState) || typeof dueState.nextRunAt !== "string") return undefined;
  return Number.isNaN(Date.parse(dueState.nextRunAt)) ? undefined : dueState.nextRunAt;
}

async function advanceSchedule(
  path: string,
  schedule: OmegaDurableTaskSchedule,
  records: readonly DurableRunRecord[]
): Promise<OmegaDurableTaskSchedule> {
  const completedDueTimes = records
    .filter(
      (record) =>
        record.metadata?.durableTaskScheduleId === schedule.scheduleId &&
        isTerminalRun(record)
    )
    .map(scheduledDueTime)
    .filter((dueTime): dueTime is string => dueTime !== undefined)
    .sort();
  const newestDueTime = completedDueTimes.at(-1);
  if (!newestDueTime || newestDueTime <= (schedule.lastRunAt ?? "")) return schedule;

  const updated = { ...schedule, lastRunAt: newestDueTime };
  await writeAtomic(path, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

function outcomeCount(report: unknown): number | undefined {
  if (!isRecord(report) || !Array.isArray(report.outcomes)) return undefined;
  return report.outcomes.length;
}

export function nextCycleDeadline(previousDeadline: number): number {
  return previousDeadline + CYCLE_INTERVAL_MS;
}

export async function runScheduledNightShift(config: CrewConfig): Promise<string> {
  const started = new Date();
  const startedAt = started.toISOString();
  const dateDirectory = join(config.root, "runs", startedAt.slice(0, 10));
  const summaryPath = join(dateDirectory, "summary.json");
  const schedulePath = join(dateDirectory, SCHEDULE_FILE);
  await mkdir(dateDirectory, { recursive: true });

  const logger = new RunLogger(dateDirectory);
  const summary: ScheduleSummary = {
    startedAt,
    endedAt: null,
    scheduledDurationMs: NIGHT_SHIFT_DURATION_MS,
    cycleIntervalMs: CYCLE_INTERVAL_MS,
    cyclesStarted: 0,
    failedCycles: 0,
    status: "running"
  };
  await writeSummary(summaryPath, summary);

  let schedule: OmegaDurableTaskSchedule;
  let store: SqliteDurableRunStore;
  try {
    schedule = await loadOrCreateSchedule(schedulePath);
    store = await SqliteDurableRunStore.open(join(dateDirectory, RUN_STORE_FILE));
  } catch (error) {
    summary.endedAt = new Date().toISOString();
    summary.status = "failed";
    summary.failureReason = errorMessage(error);
    await writeSummary(summaryPath, summary);
    throw error;
  }
  let activeEpochId: string | undefined;
  let cycleInvoked = false;
  let cyclePromise: Promise<string> | undefined;
  const shutdown = new AbortController();
  const heartbeatShutdown = new AbortController();
  let stopRequested = false;
  const onShutdown = () => {
    stopRequested = true;
    shutdown.abort();
  };
  process.once("SIGINT", onShutdown);
  process.once("SIGTERM", onShutdown);

  let heartbeatError: string | undefined;
  const heartbeatTask = writeHeartbeats(logger, heartbeatShutdown.signal).catch(
    (error: unknown) => {
      heartbeatError = errorMessage(error);
      process.stderr.write(`Night Shift heartbeat logging failed: ${heartbeatError}\n`);
    }
  );
  let failureReason: string | undefined;

  const executeCycle = async ({ epochId }: { epochId: string }) => {
    if (!activeEpochId || epochId !== activeEpochId) {
      throw new Error("The requested cycle epoch does not match the queued schedule.");
    }
    if (!cyclePromise) {
      cycleInvoked = true;
      summary.cyclesStarted += 1;
      cyclePromise = (async () => {
        await logger.record({
          timestamp: new Date().toISOString(),
          stepId: "scheduler.cycle-started",
          agent: "scheduler",
          issueKey: null,
          status: "succeeded",
          durationMs: 0,
          reason: `Starting durable scheduled cycle for epoch ${epochId}.`
        });
        try {
          const cycleDirectory = await runNightShift(config, undefined, epochId);
          const report: unknown = JSON.parse(
            await readFile(join(cycleDirectory, "report.json"), "utf8")
          );
          const issueCount = outcomeCount(report);
          await logger.record({
            timestamp: new Date().toISOString(),
            stepId:
              issueCount === 0
                ? "scheduler.no-safe-issues"
                : "scheduler.cycle-completed",
            agent: "scheduler",
            issueKey: null,
            status: "succeeded",
            durationMs: 0,
            reason:
              issueCount === 0
                ? "No safe issues remain; waiting for Scout to check for new open issues next cycle."
                : `Cycle completed with ${issueCount ?? "an unknown number of"} issue outcomes.`
          });
          return cycleDirectory;
        } catch (error) {
          summary.failedCycles += 1;
          const reason = errorMessage(error);
          await logger.record({
            timestamp: new Date().toISOString(),
            stepId: "scheduler.cycle-failed",
            agent: "scheduler",
            issueKey: null,
            status: "failed",
            durationMs: 0,
            reason: `${reason} The schedule will continue at the next cycle.`
          });
          throw error;
        }
      })();
    }
    return { epochId, reportDirectory: await cyclePromise };
  };
  const cycleTool = tool({
    name: "run_night_shift_cycle",
    description: "Run exactly one scheduled Night Shift Crew cycle for the supplied epoch.",
    inputSchema: { epochId: "string" },
    execute: executeCycle
  });

  let dueTaskScheduler: DurableRunDueTaskScheduler;
  let worker: DurableRunWorker;
  try {
    const app = createOmega({
      providers: [createProviderFromModel(config.omegaModel)],
      tools: [cycleTool]
    });
    const controller = new DurableRunController({
      runtime: app.runtime,
      store
    });
    dueTaskScheduler = new DurableRunDueTaskScheduler({
      controller,
      maxAttempts: 1,
      resolveRun: (plan) => ({
        agent: {
          id: "night-shift-scheduled-cycle",
          name: "Night Shift Scheduled Cycle",
          instructions:
            "Call run_night_shift_cycle exactly once with the epochId from the input. Do not invent another epoch or perform any other work.",
          model: config.omegaModel,
          tools: ["run_night_shift_cycle"]
        },
        input: {
          input: `Run one crew cycle for epoch ${plan.nextEpochId}. Pass that exact epochId to run_night_shift_cycle.`
        }
      })
    });
    worker = new DurableRunWorker({
      controller,
      workerId: "night-shift",
      maxRuns: 1,
      recoverStaleAfterMs: 30_000
    });
  } catch (error) {
    shutdown.abort();
    heartbeatShutdown.abort();
    process.off("SIGINT", onShutdown);
    process.off("SIGTERM", onShutdown);
    await heartbeatTask;
    summary.endedAt = new Date().toISOString();
    summary.status = "failed";
    summary.failureReason = errorMessage(error);
    await writeSummary(summaryPath, summary);
    store.close();
    throw error;
  }

  const scheduleStartedAt = Date.now();
  const endTime = scheduleStartedAt + NIGHT_SHIFT_DURATION_MS;
  try {
    await logger.record({
      timestamp: startedAt,
      stepId: "scheduler.started",
      agent: "scheduler",
      issueKey: null,
      status: "succeeded",
      durationMs: 0,
      reason: "Starting eight-hour Omega durable-task schedule; first cycle is due now."
    });

    let nextCycleAt = scheduleStartedAt;
    while (!shutdown.signal.aborted && Date.now() < endTime) {
      const waitMs = nextCycleAt - Date.now();
      if (waitMs > 0) await wait(waitMs, shutdown.signal);
      if (shutdown.signal.aborted || Date.now() >= endTime) break;

      try {
        const receipt = await runDueOmegaDurableTaskSchedules({
          schedules: [schedule],
          queue: dueTaskScheduler
        });
        const dueRecord = receipt.records.find(
          (record) => record.scheduleId === SCHEDULE_ID && record.due
        );
        activeEpochId = dueRecord?.nextEpochId;
        cycleInvoked = false;
        cyclePromise = undefined;

        if (dueRecord) {
          await worker.run();
          const records = await store.list();
          const durableRun = scheduleRunRecord(records, dueRecord.nextEpochId);
          if (durableRun && isTerminalRun(durableRun) && !cycleInvoked) {
            await logger.record({
              timestamp: new Date().toISOString(),
              stepId: "scheduler.cycle-tool-fallback",
              agent: "scheduler",
              issueKey: null,
              status: "succeeded",
              durationMs: 0,
              reason:
                "The durable run ended without invoking the cycle tool; running the same idempotent epoch directly."
            });
            activeEpochId = dueRecord.nextEpochId;
            cyclePromise = undefined;
            cycleInvoked = false;
            await executeCycle({ epochId: dueRecord.nextEpochId });
          }
          schedule = await advanceSchedule(schedulePath, schedule, records);
        } else {
          await logger.record({
            timestamp: new Date().toISOString(),
            stepId: "scheduler.schedule-not-due",
            agent: "scheduler",
            issueKey: null,
            status: "skipped",
            durationMs: 0,
            reason: "No scheduled cycle is due; waiting for the next 20-minute tick."
          });
        }
      } catch (error) {
        const reason = errorMessage(error);
        await logger.record({
          timestamp: new Date().toISOString(),
          stepId: "scheduler.tick-failed",
          agent: "scheduler",
          issueKey: null,
          status: "failed",
          durationMs: 0,
          reason: `${reason} The schedule will continue at the next tick.`
        });
        process.stderr.write(`Night Shift scheduler tick failed: ${reason}\n`);
      }

      nextCycleAt = nextCycleDeadline(nextCycleAt);
    }
  } catch (error) {
    failureReason = errorMessage(error);
    throw error;
  } finally {
    shutdown.abort();
    heartbeatShutdown.abort();
    process.off("SIGINT", onShutdown);
    process.off("SIGTERM", onShutdown);
    try {
      await heartbeatTask;

      summary.endedAt = new Date().toISOString();
      summary.status = stopRequested
        ? "stopped"
        : failureReason
          ? "failed"
          : "completed";
      if (heartbeatError) summary.heartbeatError = heartbeatError;
      if (failureReason) summary.failureReason = failureReason;
      await writeSummary(summaryPath, summary);
      await logger.record({
        timestamp: summary.endedAt,
        stepId: "scheduler.ended",
        agent: "scheduler",
        issueKey: null,
        status: "succeeded",
        durationMs: Date.now() - started.getTime(),
        reason: `Night shift ended after ${summary.cyclesStarted} scheduled cycles.`
      });
    } finally {
      store.close();
    }
  }

  return dateDirectory;
}
