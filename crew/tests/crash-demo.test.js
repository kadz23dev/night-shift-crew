import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "@jest/globals";

test(
  "crash demo resumes without repeating the branch, Tirion fix, or PR",
  async () => {
    const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/crash-demo.ts"],
      {
        cwd: packageDirectory,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    const timeout = setTimeout(() => child.kill(), 60_000);
    const exitCode = await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    clearTimeout(timeout);

    expect(exitCode).toBe(0);
    expect(output).toContain("CRASH DEMO PASSED");
    expect(output).toContain("RESUMED from step 7 of 9");
    expect(output).toContain("Branch creations: 1");
    expect(output).toContain("Tirion calls: 1");
    expect(output).toContain("PR creations: 1");
  },
  70_000
);
