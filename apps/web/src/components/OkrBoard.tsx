"use client";

import {
  formatMetricValue,
  formatPacingStatus,
  formatShortDate,
} from "@/lib/format";
import type { SerializedDashboardSummary } from "@/lib/types";

interface OkrBoardProps {
  objectives: SerializedDashboardSummary["objectives"];
  onOpenCoach: (prompt: string) => void;
}

function pacingPillClass(status: string): string {
  switch (status) {
    case "ahead":
    case "achieved":
      return "pill pill-cypress";
    case "behind":
      return "pill pill-clay";
    default:
      return "pill pill-ochre";
  }
}

export function OkrBoard({ objectives, onOpenCoach }: OkrBoardProps) {
  return (
    <section className="card card-padded" aria-labelledby="okr-heading">
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <span className="section-eyebrow">Active 90-Day Horizon</span>
          <h2 id="okr-heading" className="card-title">
            Objectives &amp; Key Results
          </h2>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => onOpenCoach("Review OKR pacing")}
        >
          Review with coach →
        </button>
      </div>

      {objectives.length === 0 ? (
        <div className="empty-state">
          No active 90-day objectives yet. Open Coach Chat and ask to{" "}
          <strong>Run Day-0 Onboarding</strong> to pull your Garmin baseline and
          define measurable targets.
        </div>
      ) : (
        <div className="okr-list">
          {objectives.map(({ objective, keyResults, pacing }) => {
            const krPctMap = new Map(
              pacing.keyResults.map((kp) => [kp.id, kp.percentComplete])
            );

            return (
              <article key={objective.id} className="okr-card">
                <div className="okr-head">
                  <div>
                    <h3 className="okr-title">{objective.title}</h3>
                    <div className="okr-dates">
                      {formatShortDate(objective.startDate)} →{" "}
                      {formatShortDate(objective.targetDate)} · Expected pace{" "}
                      {Math.round(pacing.expectedPacePercent)}%
                    </div>
                  </div>
                  <span className={pacingPillClass(pacing.status)}>
                    <span className="pill-dot" />
                    {formatPacingStatus(pacing.status)} ·{" "}
                    {Math.round(pacing.percentComplete)}%
                  </span>
                </div>

                <div
                  className="okr-overall-track"
                  role="progressbar"
                  aria-valuenow={Math.round(pacing.percentComplete)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${objective.title} overall progress`}
                >
                  <div
                    className="okr-overall-fill"
                    style={{
                      width: `${Math.min(100, Math.max(0, pacing.percentComplete))}%`,
                    }}
                  />
                  <span
                    className="okr-pace-marker"
                    style={{
                      left: `${Math.min(100, Math.max(0, pacing.expectedPacePercent))}%`,
                    }}
                    title={`Expected linear pace: ${Math.round(pacing.expectedPacePercent)}%`}
                  />
                </div>

                <div className="kr-list">
                  {keyResults.map((kr) => {
                    const pct = krPctMap.get(kr.id) ?? 0;
                    return (
                      <div key={kr.id} className="kr-row">
                        <div className="kr-meta">
                          <span className="kr-label">{kr.label}</span>
                          <span className="kr-nums tabular">
                            {formatMetricValue(kr.baselineValue, "")} →{" "}
                            <strong style={{ color: "var(--ink-primary)" }}>
                              {formatMetricValue(kr.currentValue, kr.unit)}
                            </strong>{" "}
                            / {formatMetricValue(kr.targetValue, kr.unit)}
                          </span>
                        </div>
                        <div className="kr-track">
                          <div
                            className="kr-fill"
                            style={{
                              width: `${Math.min(100, Math.max(0, pct))}%`,
                              background:
                                pct >= 100 ? "var(--cypress)" : "var(--sage-3)",
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
