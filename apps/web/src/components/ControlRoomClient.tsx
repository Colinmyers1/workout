"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  Clock,
  LogOut,
  MessageSquare,
  Moon,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  X,
  Zap,
} from "lucide-react";
import { authClient } from "@/lib/auth-client";
import {
  formatBucketLabel,
  formatEasternDisplayDate,
  formatMinutesLabel,
  formatRelativeSyncTime,
  formatShortDate,
  formatSkillLabel,
  pickEpigraphForDate,
} from "@/lib/format";
import type { SerializedDashboardSummary, VideoBucket } from "@/lib/types";
import { ActivityHeatmap } from "./ActivityHeatmap";
import { CoachChatDrawer } from "./CoachChatDrawer";
import { OkrBoard } from "./OkrBoard";
import { WhoRings } from "./WhoRings";

interface ControlRoomClientProps {
  initialData: SerializedDashboardSummary;
}

const BUCKET_OPTIONS: VideoBucket[] = [
  "strength",
  "cardio",
  "mobility",
  "core",
  "streak_saver",
  "warmup",
  "cooldown",
];

function garminBadgeInfo(status: SerializedDashboardSummary["appState"]["garminStatus"]) {
  switch (status) {
    case "connected":
      return { label: "Connected", className: "pill pill-cypress" };
    case "needs_reauth":
      return { label: "Needs Re-auth", className: "pill pill-clay" };
    default:
      return { label: "Not Linked", className: "pill pill-ochre" };
  }
}

export function ControlRoomClient({ initialData }: ControlRoomClientProps) {
  const router = useRouter();
  const [data, setData] = useState<SerializedDashboardSummary>(initialData);
  const [syncing, setSyncing] = useState(false);
  const [launching, setLaunching] = useState<"primary" | "saver" | null>(null);
  const [mutatingState, setMutatingState] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [coachOpen, setCoachOpen] = useState(false);
  const [coachPrompt, setCoachPrompt] = useState<string | null>(null);
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [addChannelOpen, setAddChannelOpen] = useState(false);

  // Manual activity modal state
  const [manualCategory, setManualCategory] = useState<
    "strength" | "cardio" | "mobility" | "other"
  >("cardio");
  const [manualDurationMin, setManualDurationMin] = useState("25");
  const [manualRpe, setManualRpe] = useState("6");
  const [manualNote, setManualNote] = useState("");

  // Add creator form state
  const [newChannelId, setNewChannelId] = useState("");
  const [newChannelName, setNewChannelName] = useState("");
  const [newChannelBucket, setNewChannelBucket] =
    useState<VideoBucket>("strength");

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const epigraph = pickEpigraphForDate(data.todayEt);
  const garminBadge = garminBadgeInfo(data.appState.garminStatus);
  const isDeferredToday = data.appState.deferredToEveningDate === data.todayEt;
  const isRestDayToday = data.appState.restDayDate === data.todayEt;
  const trainerNotes = data.recentLogs.filter((l) => Boolean(l.trainerNote));

  async function refreshDashboard() {
    const res = await fetch("/api/dashboard", { cache: "no-store" });
    if (res.ok) {
      const next = (await res.json()) as SerializedDashboardSummary;
      setData(next);
    }
  }

  async function patchState(payload: Record<string, unknown>, successMsg: string) {
    setMutatingState(true);
    try {
      const res = await fetch("/api/state", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        showToast(body.error ?? "Update failed.");
        return false;
      }
      const next = (await res.json()) as SerializedDashboardSummary;
      setData(next);
      showToast(successMsg);
      return true;
    } catch {
      showToast("Network error while saving.");
      return false;
    } finally {
      setMutatingState(false);
    }
  }

  async function handleSyncGarmin() {
    setSyncing(true);
    try {
      const res = await fetch("/api/garmin/sync", { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as {
        status?: string;
        error?: string;
        insertedCount?: number;
        mergedCount?: number;
      };
      if (body.status === "connected") {
        showToast(
          `Garmin synced (${body.insertedCount ?? 0} new, ${body.mergedCount ?? 0} merged).`
        );
      } else if (body.status === "needs_reauth") {
        showToast("Garmin needs re-auth — re-seed tokens via CLI.");
      } else {
        showToast(body.error ?? "Garmin service is not linked yet.");
      }
      await refreshDashboard();
    } catch {
      showToast("Could not reach Garmin sync endpoint.");
    } finally {
      setSyncing(false);
    }
  }

  async function handleLaunchPrimary() {
    if (
      data.todaySession &&
      data.todaySession.skillUsed === data.recommendation.skill &&
      data.todaySession.status !== "skipped"
    ) {
      router.push(`/s/${data.todaySession.id}`);
      return;
    }

    setLaunching("primary");
    try {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          skillUsed: data.recommendation.skill,
          bucket: data.recommendation.bucket,
          targetDurationMin: data.recommendation.maxDurationMin,
          scheduledDate: data.todayEt,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        showToast(body.error ?? "Could not create session.");
        return;
      }
      const created = (await res.json()) as { sessionId: string };
      router.push(`/s/${created.sessionId}`);
    } catch {
      showToast("Network error launching session.");
    } finally {
      setLaunching(null);
    }
  }

  async function handleLaunchStreakSaver() {
    setLaunching("saver");
    try {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          skillUsed: "streak-saver",
          bucket: "streak_saver",
          targetDurationMin: 10,
          scheduledDate: data.todayEt,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        showToast(body.error ?? "Could not create Streak Saver.");
        return;
      }
      const created = (await res.json()) as { sessionId: string };
      router.push(`/s/${created.sessionId}`);
    } catch {
      showToast("Network error launching Streak Saver.");
    } finally {
      setLaunching(null);
    }
  }

  async function handleManualSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const durationMin = Number.parseFloat(manualDurationMin);
    if (!Number.isFinite(durationMin) || durationMin <= 0) {
      showToast("Enter a valid duration in minutes.");
      return;
    }
    const rpeVal = manualRpe.trim() ? Number.parseInt(manualRpe, 10) : null;
    const ok = await patchState(
      {
        logManualActivity: {
          category: manualCategory,
          durationMin,
          rpe: rpeVal && rpeVal >= 1 && rpeVal <= 10 ? rpeVal : null,
          trainerNote: manualNote.trim() || null,
          localDate: data.todayEt,
        },
      },
      `Logged ${Math.round(durationMin)} min ${manualCategory} activity.`
    );
    if (ok) {
      setManualNote("");
      setManualModalOpen(false);
    }
  }

  async function handleAddChannel(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newChannelId.trim() || !newChannelName.trim()) return;
    const ok = await patchState(
      {
        addChannel: {
          channelId: newChannelId.trim(),
          channelName: newChannelName.trim(),
          defaultBucket: newChannelBucket,
        },
      },
      `Added ${newChannelName.trim()} to whitelist.`
    );
    if (ok) {
      setNewChannelId("");
      setNewChannelName("");
      setAddChannelOpen(false);
    }
  }

  async function handleSignOut() {
    try {
      await authClient.signOut();
    } catch {
      // Navigate to sign-in regardless
    }
    router.push("/sign-in");
    router.refresh();
  }

  function openCoachWithPrompt(prompt?: string) {
    if (prompt) setCoachPrompt(prompt);
    setCoachOpen(true);
  }

  return (
    <div style={{ minHeight: "100dvh" }}>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-brand-group">
            <span className="wordmark">
              Path<em>Fit</em>
            </span>
            <span className="topbar-date">
              {formatEasternDisplayDate(data.todayEt)} · ET
            </span>
          </div>

          <div className="topbar-actions">
            <span className={garminBadge.className} title={formatRelativeSyncTime(data.appState.lastGarminSyncAt)}>
              <span className="pill-dot" />
              Garmin: {garminBadge.label}
            </span>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleSyncGarmin()}
              disabled={syncing}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={syncing ? "spin" : undefined}
              />
              <span>{syncing ? "Syncing…" : "Sync Garmin"}</span>
            </button>

            <button
              type="button"
              className="btn btn-sage btn-sm"
              onClick={() => openCoachWithPrompt()}
            >
              <MessageSquare size={13} aria-hidden="true" />
              <span>Coach Chat</span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleSignOut()}
              aria-label="Sign out"
              title="Sign out"
            >
              <LogOut size={14} aria-hidden="true" />
              <span className="sr-only">Sign out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="page-container">
        {data.isDemo ? (
          <div className="demo-banner" role="status">
            <span>
              <strong>Local Preview Mode:</strong> <code>DATABASE_URL</code> is not
              set. Interactive sessions, debriefs, and toggles run against in-memory
              demo state.
            </span>
            <span className="mono" style={{ fontSize: 11 }}>
              SEEDED · {data.videoCount} VIDEOS
            </span>
          </div>
        ) : null}

        {/* Hero Directive Card */}
        <section className="card hero-card" aria-labelledby="directive-heading">
          <div>
            <blockquote className="hero-epigraph">
              “{epigraph.quote}”
              <cite>— {epigraph.author}</cite>
            </blockquote>

            <div className="hero-meta-row">
              <span className="pill pill-cypress">
                Today · {data.recommendation.maxDurationMin}m max
              </span>
              {data.appState.rampModeEnabled &&
              data.appState.rampCompletedMornings < 7 ? (
                <span className="pill pill-ochre">
                  2-Week Ramp · {data.appState.rampCompletedMornings}/7
                </span>
              ) : null}
              {data.recommendation.downgradedForRecovery ? (
                <span className="pill pill-clay">Recovery Downgrade</span>
              ) : null}
              {isRestDayToday ? (
                <span className="pill">Rest Day Protected</span>
              ) : null}
              {data.overloadSuggestion.recommendation === "progress" ? (
                <span className="pill pill-cypress">
                  Overload Ready · +{data.overloadSuggestion.weightDeltaLbs} lbs
                </span>
              ) : null}
              {data.overloadSuggestion.recommendation === "deload_mobility" ? (
                <span className="pill pill-clay">Deload Advised</span>
              ) : null}
            </div>

            <h1 id="directive-heading" className="hero-heading">
              {formatSkillLabel(data.recommendation.skill)}
            </h1>
            <p className="hero-rationale">{data.recommendation.reason}</p>
          </div>

          <div className="hero-cta-panel">
            <div className="hero-session-preview">
              <span>
                {data.todaySession
                  ? `${
                      data.todaySession.status === "completed"
                        ? "Completed"
                        : data.todaySession.status === "deferred_evening"
                          ? "Deferred"
                          : data.todaySession.status === "skipped"
                            ? "Skipped"
                            : "Ready"
                    } · ${formatSkillLabel(data.todaySession.skillUsed)}`
                  : "Fresh 3-stage queue"}
              </span>
              <span>
                {data.todaySession
                  ? formatMinutesLabel(data.todaySession.totalDurationSec)
                  : `~${data.recommendation.maxDurationMin} min`}
              </span>
            </div>

            <button
              type="button"
              className="btn btn-primary btn-lg"
              style={{ width: "100%" }}
              onClick={() => void handleLaunchPrimary()}
              disabled={launching !== null}
            >
              <Play size={16} aria-hidden="true" />
              <span>
                {launching === "primary"
                  ? "Preparing Player…"
                  : data.todaySession?.status === "completed"
                    ? "Open Completed Session"
                    : "Launch Session"}
              </span>
            </button>

            <div className="hero-cta-subrow">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleLaunchStreakSaver()}
                disabled={launching !== null}
              >
                <Zap size={13} aria-hidden="true" />
                <span>
                  {launching === "saver" ? "Loading…" : "10m Streak Saver"}
                </span>
              </button>

              <button
                type="button"
                className={isDeferredToday ? "btn btn-sage btn-sm" : "btn btn-secondary btn-sm"}
                onClick={() =>
                  void patchState(
                    { deferToEvening: !isDeferredToday },
                    isDeferredToday
                      ? "Restored morning window."
                      : "Deferred to tonight. 7:05 AM nudge muted."
                  )
                }
                disabled={mutatingState}
              >
                <Moon size={13} aria-hidden="true" />
                <span>{isDeferredToday ? "Deferred Tonight" : "Defer to Tonight"}</span>
              </button>
            </div>
          </div>
        </section>

        {/* Main Asymmetric Grid */}
        <div className="control-grid">
          <div className="control-col">
            <WhoRings appState={data.appState} />
            <OkrBoard
              objectives={data.objectives}
              onOpenCoach={(prompt) => openCoachWithPrompt(prompt)}
            />
            <ActivityHeatmap todayEt={data.todayEt} logs={data.heatmapLogs} />
          </div>

          <aside className="control-col" aria-label="Controls and training ledger">
            {/* Quick Controls Card */}
            <section className="card card-padded">
              <span className="section-eyebrow">Daily Safeguards</span>
              <h2 className="card-title">Quick Controls</h2>

              <div style={{ marginTop: 12 }}>
                <div className="control-row">
                  <div>
                    <div className="control-row-title">2-Week Ramp Mode</div>
                    <div className="control-row-sub">
                      Caps sessions at 10m ({data.appState.rampCompletedMornings}/7
                      mornings completed)
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={data.appState.rampModeEnabled}
                    aria-label="Toggle 2-Week Ramp Mode"
                    className="toggle-switch"
                    disabled={mutatingState}
                    onClick={() =>
                      void patchState(
                        { rampModeEnabled: !data.appState.rampModeEnabled },
                        data.appState.rampModeEnabled
                          ? "Graduated to full session programming."
                          : "2-Week Ramp Mode enabled (10m max)."
                      )
                    }
                  >
                    <span className="toggle-knob" />
                  </button>
                </div>

                <div className="control-row">
                  <div>
                    <div className="control-row-title">Manual Activity</div>
                    <div className="control-row-sub">
                      Log a walk, run, or gym lift without YouTube
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setManualModalOpen(true)}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>Log</span>
                  </button>
                </div>

                <div className="control-row">
                  <div>
                    <div className="control-row-title">Rest Day Protection</div>
                    <div className="control-row-sub">
                      {isRestDayToday
                        ? "Active today — streak and nudges paused"
                        : "Preserves streak across deliberate recovery"}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={
                      isRestDayToday ? "btn btn-sage btn-sm" : "btn btn-secondary btn-sm"
                    }
                    disabled={mutatingState}
                    onClick={() =>
                      void patchState(
                        { markRestDay: !isRestDayToday },
                        isRestDayToday
                          ? "Rest day cleared."
                          : "Today marked as a protected rest day."
                      )
                    }
                  >
                    <ShieldCheck size={13} aria-hidden="true" />
                    <span>{isRestDayToday ? "Marked" : "Mark Rest"}</span>
                  </button>
                </div>

                <div
                  className="mono"
                  style={{
                    marginTop: 12,
                    fontSize: 11,
                    color: "var(--ink-muted)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <span>
                    <Clock
                      size={11}
                      style={{ verticalAlign: "-1px", marginRight: 5 }}
                      aria-hidden="true"
                    />
                    {formatRelativeSyncTime(data.appState.lastGarminSyncAt)}
                  </span>
                  <span>{data.garminSyncStale ? "Stale >30m" : "Fresh"}</span>
                </div>
              </div>
            </section>

            {/* Benchmarks & 14-Day Trainer Notes */}
            <section className="card card-padded">
              <span className="section-eyebrow">14-Day Ledger</span>
              <h2 className="card-title">Benchmarks &amp; Notes</h2>

              {data.overloadSuggestion.recommendation !== "maintain" ? (
                <div
                  className="card-recessed"
                  style={{
                    marginTop: 14,
                    padding: "10px 12px",
                    fontSize: 12,
                    color: "var(--ink-primary)",
                  }}
                >
                  <Activity
                    size={13}
                    style={{ verticalAlign: "-2px", marginRight: 6, color: "var(--cypress)" }}
                    aria-hidden="true"
                  />
                  {data.overloadSuggestion.reason}
                </div>
              ) : null}

              {data.recentBenchmarks.length > 0 ? (
                <div className="ledger-list">
                  {data.recentBenchmarks.slice(0, 5).map((bench) => (
                    <div key={bench.id} className="ledger-item">
                      <div>
                        <div style={{ fontWeight: 500 }}>{bench.exerciseName}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                          {formatShortDate(bench.recordedAt)} · {bench.category}
                        </div>
                      </div>
                      <div className="mono tabular" style={{ textAlign: "right", fontSize: 12 }}>
                        <div>
                          {bench.metricValue} lbs
                          {bench.reps ? ` × ${bench.reps}` : ""}
                        </div>
                        {bench.rpe !== null ? (
                          <div style={{ color: "var(--ink-muted)", fontSize: 11 }}>
                            RPE {bench.rpe}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  No strength benchmarks yet. Complete a session debrief to begin
                  tracking progressive overload.
                </div>
              )}

              {trainerNotes.length > 0 ? (
                <div style={{ marginTop: 16 }}>
                  <span className="section-eyebrow">Trainer Notes</span>
                  <div className="ledger-list" style={{ marginTop: 6 }}>
                    {trainerNotes.slice(0, 4).map((note) => (
                      <div key={note.id} className="ledger-item">
                        <div>
                          <div
                            className="mono"
                            style={{ fontSize: 11, color: "var(--ink-muted)" }}
                          >
                            {formatShortDate(note.localDate)} · {note.category}
                            {note.rpe !== null ? ` · RPE ${note.rpe}` : ""}
                          </div>
                          <p className="ledger-note" style={{ margin: "4px 0 0" }}>
                            {note.trainerNote}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>

            {/* YouTube Creator Whitelist */}
            <section className="card card-padded">
              <div
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <div>
                  <span className="section-eyebrow">
                    Catalog · {data.videoCount} Videos
                  </span>
                  <h2 className="card-title">Creator Whitelist</h2>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setAddChannelOpen((prev) => !prev)}
                >
                  {addChannelOpen ? "Cancel" : "+ Add"}
                </button>
              </div>

              {addChannelOpen ? (
                <form
                  className="card-recessed field-stack"
                  style={{ marginTop: 14, padding: 14 }}
                  onSubmit={(e) => void handleAddChannel(e)}
                >
                  <div>
                    <label htmlFor="ch-name" className="field-label">
                      Creator Name
                    </label>
                    <input
                      id="ch-name"
                      className="field-input"
                      required
                      value={newChannelName}
                      onChange={(e) => setNewChannelName(e.target.value)}
                      placeholder="e.g. Growingannanas"
                    />
                  </div>
                  <div>
                    <label htmlFor="ch-id" className="field-label">
                      YouTube Channel ID (UC…)
                    </label>
                    <input
                      id="ch-id"
                      className="field-input mono"
                      required
                      value={newChannelId}
                      onChange={(e) => setNewChannelId(e.target.value)}
                      placeholder="UC..."
                    />
                  </div>
                  <div>
                    <label htmlFor="ch-bucket" className="field-label">
                      Default Bucket
                    </label>
                    <select
                      id="ch-bucket"
                      className="field-select"
                      value={newChannelBucket}
                      onChange={(e) =>
                        setNewChannelBucket(e.target.value as VideoBucket)
                      }
                    >
                      {BUCKET_OPTIONS.map((b) => (
                        <option key={b} value={b}>
                          {formatBucketLabel(b)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={mutatingState}
                  >
                    Add Creator
                  </button>
                </form>
              ) : null}

              <div style={{ marginTop: 12 }}>
                {data.channels.map((ch) => (
                  <div key={ch.id} className="channel-item">
                    <div>
                      <div className="channel-name">{ch.channelName}</div>
                      <div className="channel-meta">
                        <span>{formatBucketLabel(ch.defaultBucket)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={ch.enabled}
                      aria-label={`Toggle ${ch.channelName}`}
                      className="toggle-switch"
                      disabled={mutatingState}
                      onClick={() =>
                        void patchState(
                          { toggleChannel: { id: ch.id, enabled: !ch.enabled } },
                          `${ch.channelName} ${ch.enabled ? "paused" : "enabled"}.`
                        )
                      }
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </aside>
        </div>
      </main>

      {/* Manual Activity Modal */}
      {manualModalOpen ? (
        <>
          <div
            className="backdrop"
            onClick={() => setManualModalOpen(false)}
            aria-hidden="true"
          />
          <div
            className="card modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="manual-modal-title"
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 16,
              }}
            >
              <div>
                <span className="section-eyebrow">Offline Entry</span>
                <h2
                  id="manual-modal-title"
                  className="display"
                  style={{ margin: 0, fontSize: 26 }}
                >
                  Log Manual Activity
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setManualModalOpen(false)}
                aria-label="Close modal"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            <form
              className="field-stack"
              onSubmit={(e) => void handleManualSubmit(e)}
            >
              <div>
                <label htmlFor="manual-category" className="field-label">
                  Category
                </label>
                <select
                  id="manual-category"
                  className="field-select"
                  value={manualCategory}
                  onChange={(e) =>
                    setManualCategory(
                      e.target.value as "strength" | "cardio" | "mobility" | "other"
                    )
                  }
                >
                  <option value="strength">Strength</option>
                  <option value="cardio">Cardio</option>
                  <option value="mobility">Mobility</option>
                  <option value="other">Other</option>
                </select>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <div>
                  <label htmlFor="manual-duration" className="field-label">
                    Duration (min)
                  </label>
                  <input
                    id="manual-duration"
                    type="number"
                    min="1"
                    max="480"
                    required
                    className="field-input mono"
                    value={manualDurationMin}
                    onChange={(e) => setManualDurationMin(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="manual-rpe" className="field-label">
                    RPE (1–10)
                  </label>
                  <input
                    id="manual-rpe"
                    type="number"
                    min="1"
                    max="10"
                    className="field-input mono"
                    value={manualRpe}
                    onChange={(e) => setManualRpe(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="manual-note" className="field-label">
                  Note (optional)
                </label>
                <textarea
                  id="manual-note"
                  className="field-textarea"
                  value={manualNote}
                  onChange={(e) => setManualNote(e.target.value)}
                  placeholder="How did it feel? Anything tight?"
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setManualModalOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={mutatingState}
                >
                  Save Activity
                </button>
              </div>
            </form>
          </div>
        </>
      ) : null}

      <CoachChatDrawer
        open={coachOpen}
        onClose={() => setCoachOpen(false)}
        initialPrompt={coachPrompt}
        onConsumeInitialPrompt={() => setCoachPrompt(null)}
      />

      {toast ? (
        <div className="toast-banner" role="status" aria-live="polite">
          <span>{toast}</span>
        </div>
      ) : null}
    </div>
  );
}
