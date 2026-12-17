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

export type IssueStage =
  | "branch_created"
  | "fixer_started"
  | "tirion_finished"
  | "committed"
  | "pushed"
  | "pr_opened"
  | "gate_checked"
  | "completed";

export interface IssueProgress {
  stage: IssueStage;
  branch: string;
  commit?: string;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  qualityGate?: "OK" | "ERROR" | "WARN" | "NONE" | "TIMEOUT";
}

export type IssueCheckpoint = (progress: IssueProgress) => Promise<void>;

export interface RunState {
  runId: string;
  startedAt: string;
  status: "running" | "completed" | "failed";
  phase: "scouting" | "fixing" | "reviewing" | "reporting" | "completed";
  nextIssueIndex: number;
  issues: CrewIssue[];
  outcomes: IssueOutcome[];
  progressByIssue: Record<string, IssueProgress>;
  scheduleEpochIds: string[];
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
