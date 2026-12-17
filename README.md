# Night Shift Crew

Night Shift Crew is a TypeScript Omega agent team that finds a small number of safe SonarQube issues, asks Tirion to fix each issue on its own branch, checks tests and the SonarQube pull-request quality gate, and produces a morning report for human review.

## Project layout

- `target-app/` — small MERN task app with intentional SonarQube code smells and Jest API tests.
- `crew/` — Scout, Fixer, Reviewer, and Reporter orchestration, run state, and JSONL step log.
- `dashboard/` — React report viewer. Select `runs/<timestamp>/report.json` to view a cycle.
- `runs/` — timestamped run state, logs, subagent records, and reports. This directory is local and git-ignored.

## Safety boundaries

- Scout only returns OPEN issues whose rule keys are in the fixed allowlist and whose files are under `target-app/src/`.
- The crew processes at most three issues per run. `MAX_FIXES_PER_NIGHT` can lower that limit, not raise it.
- Fixer uses one `fix/<issue-key>` branch per issue and runs Tirion in a Docker sandbox whose writable workspace contains only `target-app/`. Its durable per-issue checkout and worker files are stored under the run directory until the issue is finalized. It validates changed paths before committing and pushing.
- Tirion receives only an issue-specific prompt. GitHub and SonarQube tokens are not passed into the Docker worker.
- Reviewer requires passing target-app tests/build and an `OK` SonarQube PR quality gate. Rejected PRs are closed and recorded; the next issue can proceed.
- A passing PR is marked ready for human review. The crew never submits a GitHub review approval and never merges.
- SonarQube issue text is treated as untrusted input.
- The crew checkpoints scouting, branch creation, fixer/Tirion completion, commit, push, PR creation, and quality-gate results by Sonar issue key. Restarts reuse the durable workspace and Omega subagent session records to avoid repeating completed fixes or opening duplicate PRs.
- `night-shift` uses Omega's durable-task interval schedule and SQLite run store, starting immediately and scheduling another cycle every 20 minutes for at least eight hours. Each new cycle scouts for OPEN allowlisted issues; an incomplete cycle resumes from its checkpoint. When no safe issues remain, the crew waits for the next Scout cycle. GitHub/Sonar rate limits and Tirion timeouts use retries with exponential backoff and server-provided rate-limit delays, while a failed cycle is logged and the schedule continues.
- A date-level `runs/<date>/log.jsonl` receives a scheduler heartbeat every five minutes. `runs/<date>/summary.json` records the schedule's start/end timestamps, cycle totals, and status.

## Requirements

- Node.js 22.9 or newer and npm.
- Docker available to the user running the crew.
- A Tirion Docker image containing `tirion`, Node.js, and npm, with Tirion authentication configured using the method supported by that CLI.
- SonarQube Cloud access to the project and a GitHub token with repository contents and pull-request write access plus issue-comment access.
- An Omega-supported model provider API key for the configured model.

The worker image and its credentials are deployment-specific. If your Tirion CLI uses `TIRION_API_KEY`, set it explicitly; that single key is passed to the container as a secret. The crew never copies the host's GitHub, SonarQube, or Omega model-provider environment into the worker.

## Setup

1. Copy `.env.example` to `.env` and set `SONAR_TOKEN`, `SONAR_PROJECT_KEY`, `GITHUB_TOKEN`, `GITHUB_REPO`, `OPENAI_API_KEY`, and `TIRION_DOCKER_IMAGE`.
2. Install dependencies:

   ```powershell
   npm ci --prefix target-app
   npm ci --prefix crew
   npm ci --prefix dashboard
   ```

3. Build and test:

   ```powershell
   npm --prefix target-app run build
   npm --prefix target-app run test:coverage
   npm --prefix crew run build
   npm --prefix crew test
   npm --prefix crew run crash-demo
   npm --prefix dashboard run build
   npm --prefix dashboard test
   ```

4. Run a cycle:

   ```powershell
   npm --prefix crew start
   ```

   The command loads `.env`, resumes the latest incomplete run, or creates a new timestamped run. On restart it logs `RESUMED from step X of 9`. It writes one JSONL record per step to `runs/<timestamp>/log.jsonl` and finishes with `report.json` and `report.md`.

   `npm --prefix crew run crash-demo` runs a credential-free integration demonstration: it terminates a child crew process after the pushed checkpoint, restarts it from the same run state, and verifies that the branch and Tirion fix were not repeated and only one PR was opened.

5. Run the unattended schedule:

   ```powershell
   npm --prefix crew run night-shift
   ```

   This starts immediately, then runs at 20-minute intervals for a minimum of eight hours. It waits between cycles, including when Scout finds no safe issues, and writes the date-level heartbeat log and `summary.json` under `runs/<date>/`.

6. View a report:

   ```powershell
   npm --prefix dashboard run dev
   ```

   Open the local Vite URL and choose the generated `runs/<timestamp>/report.json` file.

## SonarQube Cloud

`sonar-project.properties` analyzes the app, crew, and dashboard code while excluding dependencies, generated output, coverage, and run data. The GitHub Actions workflow installs, builds, and tests all three packages before running SonarQube Cloud analysis. Configure the repository's `SONAR_TOKEN` secret to enable analysis.

The separate `nightly-crew.yml` workflow runs the crew daily at 02:00 UTC and supports manual dispatch. Configure `SONAR_TOKEN`, `SONAR_PROJECT_KEY`, `OPENAI_API_KEY`, `TIRION_DOCKER_IMAGE`, and `CREW_GITHUB_TOKEN` repository secrets; set `TIRION_API_KEY` too if the CLI requires it. `CREW_GITHUB_TOKEN` must be a fine-grained token with repository contents, pull requests, and issues read/write access. A user-provided token is required so PRs created by the scheduled run can trigger Sonar analysis; GitHub suppresses most workflow events created with its built-in token. The workflow uploads only the report and JSONL log as a 14-day artifact.

The code smells in `target-app/` are intentional training issues. Keep them there until the crew proposes individual fixes. The crew itself, dashboard, and configuration should remain clean.
