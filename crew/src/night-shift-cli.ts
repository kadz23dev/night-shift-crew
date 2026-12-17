import { loadConfig } from "./config.js";
import { runScheduledNightShift } from "./night-shift.js";

try {
  const directory = await runScheduledNightShift(loadConfig());
  process.stdout.write(`Night Shift schedule summary: ${directory}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown crew failure.";
  process.stderr.write(`Night Shift schedule failed: ${message}\n`);
  process.exitCode = 1;
}
