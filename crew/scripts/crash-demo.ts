import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNightShift, type CycleServices } from "../src/cycle.js";
import type { CrewConfig, CrewIssue } from "../src/types.js";

interface DemoCounts {
  branchCreations: number;
  tirionCalls: number;
  prCreations: number;
}

const readyMarker = "CRASH_DEMO_CHECKPOINT_READY";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDemoCounts(value: unknown): value is DemoCounts {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.branchCreations) &&
    Number.isInteger(value.tirionCalls) &&
    Number.isInteger(value.prCreations)
  );
}

async function updateCounts(path: string, update: (counts: DemoCounts) => void): Promise<void> {
  const decoded: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isDemoCounts(decoded)) throw new Error("Crash demo counter file is malformed.");
  update(decoded);
  await writeFile(path, `${JSON.stringify(decoded)}\n`, "utf8");
}

function demoConfig(root: string): CrewConfig {
  return {
    root,
    sonarToken: "demo-token",
    sonarProjectKey: "demo-project",
    sonarHostUrl: "https://sonarcloud.io",
    githubToken: "demo-token",
    githubRepo: "demo/night-shift-crew",
    omegaModel: "openai:gpt-4o-mini",
    tirionDockerImage: "night-shift-tirion:latest",
    maxFixesPerNight: 3
  };
}

function demoIssue(): CrewIssue {
  return {
    key: "DEMO-1",
    file: "target-app/src/demo.ts",
    line: 12,
    rule: "javascript:S1481",
    message: "Demonstration issue",
    severity: "MAJOR",
    rank: 1
  };
}

async function runWorker(mode: string, root: string): Promise<void> {
  const countsPath = join(root, "demo-counts.json");
  const issue = demoIssue();
  const services: CycleServices = {
    scout: async () => {
      if (mode === "restart") throw new Error("Scout must not rerun after its checkpoint.");
      return [issue];
    },
    handoff: async () => undefined,
    fix: async (_issue, _directory, _runId, progress, checkpoint) => {
      if (mode === "first") {
        await updateCounts(countsPath, (counts) => {
          counts.branchCreations += 1;
        });
        await checkpoint({ stage: "branch_created", branch: "fix/DEMO-1" });
        await checkpoint({ stage: "fixer_started", branch: "fix/DEMO-1" });
        await updateCounts(countsPath, (counts) => {
          counts.tirionCalls += 1;
        });
        await checkpoint({ stage: "tirion_finished", branch: "fix/DEMO-1" });
        await checkpoint({
          stage: "committed",
          branch: "fix/DEMO-1",
          commit: "demo-commit"
        });
        await checkpoint({
          stage: "pushed",
          branch: "fix/DEMO-1",
          commit: "demo-commit"
        });
        process.stdout.write(`${readyMarker}\n`);
        await new Promise<void>(() => undefined);
        throw new Error("The first crash-demo worker should be terminated.");
      }

      if (mode !== "restart" || progress?.stage !== "pushed" || !progress.commit) {
        throw new Error("Restart did not resume from the pushed checkpoint.");
      }
      return { branch: progress.branch, commit: progress.commit };
    },
    review: async (_issue, fixed, progress, checkpoint) => {
      if (mode !== "restart" || progress?.stage !== "pushed") {
        throw new Error("The PR must be opened only after restart.");
      }
      await updateCounts(countsPath, (counts) => {
        counts.prCreations += 1;
      });
      await checkpoint({
        stage: "pr_opened",
        branch: fixed.branch,
        commit: fixed.commit,
        pullRequestNumber: 1,
        pullRequestUrl: "https://github.com/demo/night-shift-crew/pull/1"
      });
      await checkpoint({
        stage: "gate_checked",
        branch: fixed.branch,
        commit: fixed.commit,
        pullRequestNumber: 1,
        pullRequestUrl: "https://github.com/demo/night-shift-crew/pull/1",
        qualityGate: "OK"
      });
      return {
        issue,
        status: "approved_for_human_review",
        branch: fixed.branch,
        pullRequestUrl: "https://github.com/demo/night-shift-crew/pull/1"
      };
    }
  };

  await runNightShift(demoConfig(root), services);
}

function startWorker(mode: string, root: string): ChildProcess {
  return spawn(
    process.execPath,
    ["--import", "tsx", fileURLToPath(import.meta.url), "worker", mode, root],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
}

async function waitForMarker(child: ChildProcess, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Crash demo worker did not reach its checkpoint in time."));
    }, 30_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(marker)) {
        clearTimeout(timer);
        resolve(output);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (!output.includes(marker)) {
        clearTimeout(timer);
        reject(new Error(`Crash demo worker exited before checkpoint (${code}). ${output}`));
      }
    });
  });
}

async function collectWorkerOutput(child: ChildProcess): Promise<string> {
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const timeout = setTimeout(() => child.kill(), 30_000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  clearTimeout(timeout);
  if (code !== 0) throw new Error(`Restart worker exited with code ${code}. ${output}`);
  return output;
}

async function runDemo(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "night-shift-crash-demo-"));
  const countsPath = join(root, "demo-counts.json");
  await writeFile(
    countsPath,
    `${JSON.stringify({ branchCreations: 0, tirionCalls: 0, prCreations: 0 })}\n`,
    "utf8"
  );

  try {
    const first = startWorker("first", root);
    await waitForMarker(first, readyMarker);
    const firstExit = once(first, "exit");
    first.kill();
    await firstExit;

    const resumedOutput = await collectWorkerOutput(startWorker("restart", root));
    const decoded: unknown = JSON.parse(await readFile(countsPath, "utf8"));
    if (!isDemoCounts(decoded)) throw new Error("Crash demo counter file is malformed.");
    if (
      !resumedOutput.includes("RESUMED from step 7 of 9") ||
      decoded.branchCreations !== 1 ||
      decoded.tirionCalls !== 1 ||
      decoded.prCreations !== 1
    ) {
      throw new Error(
        `Crash demo did not prove idempotent resume. Output: ${resumedOutput}; counts: ${JSON.stringify(decoded)}`
      );
    }
    process.stdout.write(
      [
        "CRASH DEMO PASSED",
        "RESUMED from step 7 of 9",
        `Branch creations: ${decoded.branchCreations}`,
        `Tirion calls: ${decoded.tirionCalls}`,
        `PR creations: ${decoded.prCreations}`
      ].join("\n") + "\n"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "worker") {
  await runWorker(process.argv[3] ?? "", process.argv[4] ?? "");
} else {
  await runDemo();
}
