export interface CrewIssue {
  key: string;
  file: string;
  line: number;
  rule: string;
  message: string;
  severity: string;
  rank: number;
}

export type IssueStatus =
  | "approved_for_human_review"
  | "rejected"
  | "failed"
  | "skipped";

export interface IssueOutcome {
  issue: CrewIssue;
  status: IssueStatus;
  reason?: string;
  branch?: string;
  pullRequestUrl?: string;
}

export interface RunState {
  runId: string;
  startedAt: string;
  status: "running" | "completed" | "failed";
  phase: "scouting" | "fixing" | "reviewing" | "reporting" | "completed";
  nextIssueIndex: number;
  issues: CrewIssue[];
  outcomes: IssueOutcome[];
}

export interface CrewConfig {
  root: string;
  sonarToken: string;
  sonarProjectKey: string;
  sonarHostUrl: string;
  githubToken: string;
  githubRepo: string;
  omegaModel: string;
  tirionApiKey?: string;
  tirionDockerImage: string;
  maxFixesPerNight: number;
}
