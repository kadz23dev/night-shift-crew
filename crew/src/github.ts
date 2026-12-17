import type { CrewConfig } from "./types.js";

export interface PullRequest {
  number: number;
  htmlUrl: string;
  state: "open" | "closed";
  draft: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePullRequest(value: unknown): PullRequest {
  if (
    !isRecord(value) ||
    typeof value.number !== "number" ||
    typeof value.html_url !== "string" ||
    (value.state !== "open" && value.state !== "closed") ||
    typeof value.draft !== "boolean"
  ) {
    throw new Error("GitHub returned an invalid pull request response.");
  }
  return {
    number: value.number,
    htmlUrl: value.html_url,
    state: value.state,
    draft: value.draft
  };
}

export class GitHubHttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "GitHubHttpError";
  }
}

export class GitHubClient {
  private readonly baseUrl: string;
  private readonly owner: string;
  private readonly token: string;

  constructor(config: Pick<CrewConfig, "githubRepo" | "githubToken">) {
    const [owner, repository] = config.githubRepo.split("/");
    if (!owner || !repository) {
      throw new Error("GITHUB_REPO must use the owner/repository format.");
    }
    this.owner = owner;
    this.token = config.githubToken;
    this.baseUrl = `https://api.github.com/repos/${owner}/${repository}`;
  }

  private async request(
    path: string,
    method: string,
    body?: Record<string, unknown>
  ): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) {
      throw new GitHubHttpError(
        `GitHub API request failed with HTTP ${response.status}.`,
        response.status
      );
    }
    if (response.status === 204) return undefined;
    return response.json();
  }

  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    const query = new URLSearchParams({
      head: `${this.owner}:${branch}`,
      state: "all",
      per_page: "100"
    });
    const result = await this.request(`/pulls?${query}`, "GET");
    if (!Array.isArray(result)) {
      throw new Error("GitHub returned an invalid pull request list.");
    }
    const match = result.find(
      (item) => isRecord(item) && isRecord(item.head) && item.head.ref === branch
    );
    return match === undefined ? undefined : parsePullRequest(match);
  }

  async openDraftPullRequest(input: {
    branch: string;
    issueKey: string;
    file: string;
    line: number;
    rule: string;
    message: string;
    commit: string;
  }): Promise<PullRequest> {
    const existing = await this.findPullRequest(input.branch);
    if (existing) return existing;

    const result = await this.request("/pulls", "POST", {
      title: `fix(target-app): ${input.rule} (${input.issueKey})`,
      head: input.branch,
      base: "main",
      draft: true,
      body: [
        `Resolves SonarQube issue \`${input.issueKey}\`.`,
        "",
        `- File: \`${input.file}:${input.line}\``,
        `- Rule: \`${input.rule}\``,
        `- Commit: \`${input.commit}\``,
        "",
        "Created as a draft for automated SonarQube quality-gate review.",
        "No merge will be performed automatically."
      ].join("\n")
    });
    return parsePullRequest(result);
  }

  async closePullRequest(number: number): Promise<void> {
    await this.request(`/pulls/${number}`, "PATCH", { state: "closed" });
  }

  async markReadyForHumanReview(number: number): Promise<void> {
    await this.request(`/pulls/${number}`, "PATCH", { draft: false });
    await this.request(`/issues/${number}/comments`, "POST", {
      body:
        "Approved for human review: the SonarQube quality gate passed and target-app tests passed. This is not a GitHub review approval; no merge was performed."
    });
  }

  async comment(number: number, message: string): Promise<void> {
    await this.request(`/issues/${number}/comments`, "POST", { body: message });
  }
}
