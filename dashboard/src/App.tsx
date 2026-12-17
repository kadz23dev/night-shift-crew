import { useState, type ChangeEvent } from "react";
import {
  parseMorningReport,
  safePullRequestUrl,
  type MorningReport,
  type OutcomeStatus
} from "./report.js";

const statusLabels: Record<OutcomeStatus, string> = {
  approved_for_human_review: "Human review",
  rejected: "Rejected",
  failed: "Failed",
  skipped: "Skipped"
};

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export default function App() {
  const [report, setReport] = useState<MorningReport>();
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");

  async function loadReport(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const contents: unknown = JSON.parse(await file.text());
      const parsed = parseMorningReport(contents);
      setReport(parsed);
      setFileName(file.name);
      setError("");
    } catch (loadError) {
      setReport(undefined);
      setFileName("");
      setError(
        loadError instanceof Error
          ? loadError.message
          : "Could not read the selected report."
      );
    }
    input.value = "";
  }

  function clearReport(): void {
    setReport(undefined);
    setFileName("");
    setError("");
  }

  return (
    <main className="shell">
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Night Shift Crew home">
          <span className="brand-mark" aria-hidden="true">NS</span>
          <span>Night Shift Crew</span>
        </a>
        <span className="topbar-note">OVERNIGHT CODE QUALITY</span>
      </header>

      <section className="intro" aria-labelledby="page-title">
        <p className="eyebrow">MORNING HANDOFF</p>
        <h1 id="page-title">The overnight report.</h1>
        <p className="intro-copy">
          Review what Scout found, what the Fixer changed, and which pull requests
          are ready for a human.
        </p>
        <div className="report-actions">
          <input
            id="report-file"
            className="file-input"
            type="file"
            accept=".json,application/json"
            onChange={(event) => void loadReport(event)}
          />
          <label className="file-button" htmlFor="report-file">
            Choose report.json
          </label>
          {fileName && <span className="file-name">{fileName}</span>}
          {report && (
            <button className="text-button" type="button" onClick={clearReport}>
              Clear report
            </button>
          )}
        </div>
        <p className="helper-text">
          Select a report from <code>runs/&lt;timestamp&gt;/report.json</code>.
        </p>
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
      </section>

      {!report ? (
        <section className="empty-panel" aria-live="polite">
          <span className="empty-indicator" aria-hidden="true" />
          <div>
            <h2>Waiting for a report</h2>
            <p>Choose a generated JSON report to see the overnight results.</p>
          </div>
        </section>
      ) : (
        <ReportView report={report} />
      )}

      <footer className="footer">
        <span>Human review stays in the loop.</span>
        <span>No pull requests are merged automatically.</span>
      </footer>
    </main>
  );
}

function ReportView({ report }: { report: MorningReport }) {
  const totals = [
    {
      label: "For human review",
      value: report.totals.approvedForHumanReview,
      className: "approved"
    },
    { label: "Rejected", value: report.totals.rejected, className: "rejected" },
    { label: "Failed", value: report.totals.failed, className: "failed" },
    { label: "Skipped", value: report.totals.skipped, className: "skipped" }
  ];

  return (
    <>
      <section className="report-heading" aria-labelledby="run-title">
        <div>
          <p className="eyebrow">RUN SUMMARY</p>
          <h2 id="run-title">{report.projectKey}</h2>
        </div>
        <dl className="run-meta">
          <div>
            <dt>Run ID</dt>
            <dd>{report.runId}</dd>
          </div>
          <div>
            <dt>Completed</dt>
            <dd>{formatDate(report.completedAt)}</dd>
          </div>
          <div>
            <dt>Nightly limit</dt>
            <dd>{report.maxFixesPerNight} fixes</dd>
          </div>
        </dl>
      </section>

      <section className="summary-grid" aria-label="Outcome totals">
        {totals.map((total) => (
          <article className={`summary-card ${total.className}`} key={total.label}>
            <p>{total.label}</p>
            <strong>{total.value}</strong>
          </article>
        ))}
      </section>

      <section className="issues-section" aria-labelledby="issues-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">ISSUE BY ISSUE</p>
            <h2 id="issues-title">Review queue</h2>
          </div>
          <span className="issue-count">{report.outcomes.length} processed</span>
        </div>
        {report.outcomes.length === 0 ? (
          <div className="no-issues">No safe allowlisted issues were found.</div>
        ) : (
          <div className="table-scroll">
            <table>
              <caption className="sr-only">
                SonarQube issues and the outcome of each automated fix attempt
              </caption>
              <thead>
                <tr>
                  <th scope="col">Issue</th>
                  <th scope="col">Location</th>
                  <th scope="col">Rule</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Notes</th>
                </tr>
              </thead>
              <tbody>
                {report.outcomes.map((outcome) => {
                  const pullRequestUrl = safePullRequestUrl(outcome.pullRequestUrl);
                  return (
                    <tr key={outcome.issue.key}>
                      <td className="issue-key">{outcome.issue.key}</td>
                      <td className="location">
                        {outcome.issue.file}:{outcome.issue.line}
                      </td>
                      <td><code>{outcome.issue.rule}</code></td>
                      <td>
                        <span className={`status-badge ${outcome.status}`}>
                          {statusLabels[outcome.status]}
                        </span>
                      </td>
                      <td className="notes">
                        {outcome.reason ?? outcome.branch ?? "—"}
                        {pullRequestUrl && (
                          <a
                            className="pr-link"
                            href={pullRequestUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Open pull request
                          </a>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
