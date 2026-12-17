import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CrewConfig } from "./types.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_FIXES = 3;

function required(name: string, value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return normalized;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CrewConfig {
  const sonarHostUrl = env.SONAR_HOST_URL?.trim() || "https://sonarcloud.io";
  const sonarUrl = new URL(sonarHostUrl);
  if (sonarUrl.protocol !== "https:" || sonarUrl.username || sonarUrl.password) {
    throw new Error("SONAR_HOST_URL must be an HTTPS URL without credentials.");
  }

  const githubRepo = required("GITHUB_REPO", env.GITHUB_REPO);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(githubRepo)) {
    throw new Error("GITHUB_REPO must use the owner/repository format.");
  }

  const maxFixesPerNight = Number(env.MAX_FIXES_PER_NIGHT ?? MAX_FIXES);
  const tirionApiKey = env.TIRION_API_KEY?.trim();
  if (
    !Number.isInteger(maxFixesPerNight) ||
    maxFixesPerNight < 1 ||
    maxFixesPerNight > MAX_FIXES
  ) {
    throw new Error(`MAX_FIXES_PER_NIGHT must be an integer from 1 to ${MAX_FIXES}.`);
  }

  return {
    root: REPO_ROOT,
    sonarToken: required("SONAR_TOKEN", env.SONAR_TOKEN),
    sonarProjectKey: required("SONAR_PROJECT_KEY", env.SONAR_PROJECT_KEY),
    sonarHostUrl: sonarUrl.origin,
    githubToken: required("GITHUB_TOKEN", env.GITHUB_TOKEN),
    githubRepo,
    omegaModel: env.OMEGA_LIVE_MODEL?.trim() || "openai:gpt-4o-mini",
    ...(tirionApiKey ? { tirionApiKey } : {}),
    tirionDockerImage: required("TIRION_DOCKER_IMAGE", env.TIRION_DOCKER_IMAGE),
    maxFixesPerNight
  };
}
