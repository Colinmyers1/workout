"use client";

import type { SerializedAppState } from "@/lib/types";

interface WhoRingsProps {
  appState: SerializedAppState;
}

interface RingGaugeProps {
  value: number;
  target: number;
  label: string;
  unitLabel: string;
  accentColor: string;
  trackColor?: string;
}

function RingGauge({
  value,
  target,
  label,
  unitLabel,
  accentColor,
  trackColor = "#E2DDD3",
}: RingGaugeProps) {
  const size = 124;
  const strokeWidth = 10;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const ratio = target > 0 ? Math.min(1, Math.max(0, value / target)) : 0;
  const dashOffset = circumference * (1 - ratio);

  return (
    <div className="ring-item">
      <div className="ring-svg-wrap" role="img" aria-label={`${label}: ${value} of ${target} ${unitLabel}`}>
        <svg viewBox={`0 0 ${size} ${size}`} width="100%" height="100%">
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={trackColor}
            strokeWidth={strokeWidth}
          />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={accentColor}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            style={{ transition: "stroke-dashoffset 480ms ease" }}
          />
        </svg>
        <div className="ring-center">
          <span className="ring-value tabular">{value}</span>
          <span className="ring-target tabular">
            / {target} {unitLabel}
          </span>
        </div>
      </div>
      <span className="ring-label">{label}</span>
    </div>
  );
}

export function WhoRings({ appState }: WhoRingsProps) {
  const targetIntensity =
    appState.athleteProfileJson?.targetWeeklyIntensityMins ?? 150;
  const targetStrength =
    appState.athleteProfileJson?.targetWeeklyStrengthCount ?? 2;

  const hrvDeltaPct =
    appState.lastOvernightHrv !== null &&
    appState.baselineHrv !== null &&
    appState.baselineHrv > 0
      ? Math.round(
          ((appState.lastOvernightHrv - appState.baselineHrv) /
            appState.baselineHrv) *
            100
        )
      : null;

  const sleepAlert =
    appState.lastOvernightSleepHours !== null &&
    appState.lastOvernightSleepHours < 6.0;
  const hrvAlert = hrvDeltaPct !== null && hrvDeltaPct <= -15;

  return (
    <section className="card card-padded" aria-labelledby="who-heading">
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
          <span className="section-eyebrow">WHO Weekly Longevity Targets</span>
          <h2 id="who-heading" className="card-title">
            Consistency &amp; Readiness
          </h2>
        </div>
        <span className="pill">
          <span
            className="pill-dot"
            style={{
              background:
                appState.weeklyIntensityMins >= targetIntensity &&
                appState.weeklyStrengthCount >= targetStrength
                  ? "var(--cypress)"
                  : "var(--ochre)",
            }}
          />
          {Math.round((appState.weeklyIntensityMins / Math.max(1, targetIntensity)) * 100)}%
          cardio goal
        </span>
      </div>

      <div className="who-grid">
        <RingGauge
          value={appState.weeklyIntensityMins}
          target={targetIntensity}
          label="Intensity Minutes"
          unitLabel="min"
          accentColor="#284B3B"
        />
        <RingGauge
          value={appState.weeklyStrengthCount}
          target={targetStrength}
          label="Strength Sessions"
          unitLabel="days"
          accentColor="#B66A28"
        />

        <div className="telemetry-grid">
          <div className="telemetry-tile">
            <span className="telemetry-label">Streak</span>
            <span className="telemetry-val tabular">
              {appState.currentStreak}
              <span style={{ fontSize: 13, fontWeight: 400, marginLeft: 3 }}>
                d
              </span>
            </span>
            <span className="telemetry-sub">
              Best {appState.longestStreak}d
            </span>
          </div>

          <div className="telemetry-tile">
            <span className="telemetry-label">Freezes</span>
            <span className="telemetry-val tabular">
              {appState.streakFreezes}
              <span style={{ fontSize: 13, fontWeight: 400, marginLeft: 3 }}>
                / 2
              </span>
            </span>
            <span className="telemetry-sub">1 earned / 7d</span>
          </div>

          <div className="telemetry-tile">
            <span className="telemetry-label">Sleep</span>
            <span
              className="telemetry-val tabular"
              style={{ color: sleepAlert ? "var(--clay)" : "var(--ink-primary)" }}
            >
              {appState.lastOvernightSleepHours !== null
                ? `${appState.lastOvernightSleepHours.toFixed(1)}h`
                : "—"}
            </span>
            <span className="telemetry-sub">
              {sleepAlert ? "Below 6h floor" : "Overnight Garmin"}
            </span>
          </div>

          <div className="telemetry-tile">
            <span className="telemetry-label">HRV</span>
            <span
              className="telemetry-val tabular"
              style={{ color: hrvAlert ? "var(--clay)" : "var(--ink-primary)" }}
            >
              {appState.lastOvernightHrv !== null
                ? `${Math.round(appState.lastOvernightHrv)}`
                : "—"}
              {appState.lastOvernightHrv !== null ? (
                <span style={{ fontSize: 12, fontWeight: 400, marginLeft: 2 }}>
                  ms
                </span>
              ) : null}
            </span>
            <span className="telemetry-sub">
              {hrvDeltaPct !== null
                ? `${hrvDeltaPct >= 0 ? "+" : ""}${hrvDeltaPct}% vs base (${Math.round(appState.baselineHrv ?? 0)})`
                : "Baseline pending"}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
