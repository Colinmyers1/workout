"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, Loader2 } from "lucide-react";
import { formatSkillLabel, skillToCategory } from "@/lib/format";
import type { SerializedAppState, SerializedSession } from "@/lib/types";

interface PostWorkoutDebriefProps {
  session: SerializedSession;
  onCancel: () => void;
  onCompleted: (updatedState: SerializedAppState) => void;
}

const RPE_VALUES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

function rpeDescription(rpe: number | null): string {
  if (rpe === null) return "Select perceived effort";
  if (rpe <= 3) return "Very easy — active recovery";
  if (rpe <= 6) return "Moderate & controlled — ready to progress if repeated";
  if (rpe <= 8) return "Challenging solid work";
  return "Near maximal — note fatigue for recovery pacing";
}

export function PostWorkoutDebrief({
  session,
  onCancel,
  onCompleted,
}: PostWorkoutDebriefProps) {
  const [rpe, setRpe] = useState<number | null>(6);
  const [exerciseName, setExerciseName] = useState("");
  const [weight, setWeight] = useState("");
  const [reps, setReps] = useState("");
  const [trainerNote, setTrainerNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmedState, setConfirmedState] =
    useState<SerializedAppState | null>(null);

  const defaultBenchCategory =
    skillToCategory(session.skillUsed) === "cardio" ? "cardio" : "strength";

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);

    const parsedWeight = weight.trim() ? Number.parseFloat(weight) : null;
    const parsedReps = reps.trim() ? Number.parseInt(reps, 10) : null;

    if (
      parsedWeight !== null &&
      (!Number.isFinite(parsedWeight) || parsedWeight <= 0)
    ) {
      setError("Weight must be a positive number.");
      setSubmitting(false);
      return;
    }

    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(session.id)}/debrief`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            rpe,
            trainerNote: trainerNote.trim() || null,
            exerciseName: exerciseName.trim() || undefined,
            weight: parsedWeight,
            reps: parsedReps && Number.isFinite(parsedReps) ? parsedReps : null,
            category: defaultBenchCategory,
          }),
        }
      );

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? "Failed to save session debrief.");
        setSubmitting(false);
        return;
      }

      const data = (await res.json()) as { appState: SerializedAppState };
      setConfirmedState(data.appState);
      onCompleted(data.appState);
    } catch {
      setError("Network error while saving your debrief.");
    } finally {
      setSubmitting(false);
    }
  }

  if (confirmedState) {
    return (
      <section className="card debrief-confirm" aria-live="polite">
        <CheckCircle2 size={38} color="#284B3B" aria-hidden="true" />
        <div>
          <span className="section-eyebrow">Session Recorded</span>
          <h2 className="display" style={{ margin: "6px 0 0", fontSize: 34 }}>
            Work done. Quietly banked.
          </h2>
        </div>
        <p style={{ margin: 0, fontSize: 14, color: "var(--ink-secondary)", maxWidth: "48ch" }}>
          {formatSkillLabel(session.skillUsed)} is logged alongside your debrief
          notes. Garmin activities within ±45 minutes will merge automatically on
          the next sync.
        </p>

        <div className="debrief-stats-row">
          <span className="pill pill-cypress">
            Streak · {confirmedState.currentStreak}d
          </span>
          <span className="pill pill-ochre">
            Strength · {confirmedState.weeklyStrengthCount} this week
          </span>
          {confirmedState.rampModeEnabled &&
          confirmedState.rampCompletedMornings <= 7 ? (
            <span className="pill">
              Ramp · {confirmedState.rampCompletedMornings}/7 mornings
            </span>
          ) : null}
        </div>

        <Link href="/" className="btn btn-primary btn-lg" style={{ marginTop: 8 }}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Return to Control Room</span>
        </Link>
      </section>
    );
  }

  return (
    <section
      className="card debrief-card"
      aria-labelledby="debrief-heading"
    >
      <span className="section-eyebrow">Post-Workout Debrief</span>
      <h2 id="debrief-heading" className="display" style={{ margin: "4px 0 6px", fontSize: 32 }}>
        Weights used, RPE 1–10, anything tight?
      </h2>
      <p style={{ margin: "0 0 22px", fontSize: 14, color: "var(--ink-secondary)" }}>
        Two honest lines here feed progressive overload, recovery downgrades, and
        Sunday reviews.
      </p>

      {error ? (
        <div className="form-error" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      ) : null}

      <form className="field-stack" onSubmit={(e) => void handleSubmit(e)}>
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              gap: 10,
              marginBottom: 8,
              flexWrap: "wrap",
            }}
          >
            <span className="field-label" style={{ margin: 0 }}>
              Session RPE (1–10)
            </span>
            <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
              {rpeDescription(rpe)}
            </span>
          </div>
          <div className="rpe-grid" role="group" aria-label="Rate of perceived exertion">
            {RPE_VALUES.map((val) => (
              <button
                key={val}
                type="button"
                className="rpe-pill"
                aria-pressed={rpe === val}
                onClick={() => setRpe(val)}
              >
                {val}
              </button>
            ))}
          </div>
        </div>

        <div className="debrief-grid-3">
          <div>
            <label htmlFor="debrief-exercise" className="field-label">
              Key Exercise (optional)
            </label>
            <input
              id="debrief-exercise"
              className="field-input"
              value={exerciseName}
              onChange={(e) => setExerciseName(e.target.value)}
              placeholder="e.g. Goblet Squat"
            />
          </div>
          <div>
            <label htmlFor="debrief-weight" className="field-label">
              Weight (lbs)
            </label>
            <input
              id="debrief-weight"
              type="number"
              step="0.5"
              min="1"
              className="field-input mono"
              value={weight}
              onChange={(e) => setWeight(e.target.value)}
              placeholder="45"
            />
          </div>
          <div>
            <label htmlFor="debrief-reps" className="field-label">
              Reps
            </label>
            <input
              id="debrief-reps"
              type="number"
              min="1"
              className="field-input mono"
              value={reps}
              onChange={(e) => setReps(e.target.value)}
              placeholder="10"
            />
          </div>
        </div>

        <div>
          <label htmlFor="debrief-note" className="field-label">
            Anything tight, sore, or worth remembering?
          </label>
          <textarea
            id="debrief-note"
            className="field-textarea"
            value={trainerNote}
            onChange={(e) => setTrainerNote(e.target.value)}
            placeholder="Left hamstring slightly tight on hinges; felt strong on presses."
          />
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginTop: 6,
            flexWrap: "wrap",
          }}
        >
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onCancel}
            disabled={submitting}
          >
            Back to Player
          </button>

          <button
            type="submit"
            className="btn btn-primary btn-lg"
            disabled={submitting}
          >
            {submitting ? <Loader2 size={16} className="spin" aria-hidden="true" /> : null}
            <span>{submitting ? "Saving Debrief…" : "Save & Complete Session"}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
