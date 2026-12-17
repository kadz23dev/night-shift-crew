import { loadConfig } from "./config.js";
import { runNightShift } from "./cycle.js";

try {
  const directory = await runNightShift(loadConfig());
  process.stdout.write(`Night Shift Crew report: ${directory}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown crew failure.";
  process.stderr.write(`Night Shift Crew failed: ${message}\n`);
  process.exitCode = 1;
}
