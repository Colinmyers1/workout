"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Monitor,
  MonitorOff,
  Play,
  SkipForward,
} from "lucide-react";
import {
  formatDurationClock,
  formatMinutesLabel,
  formatSkillLabel,
} from "@/lib/format";
import type {
  SerializedAppState,
  SerializedSession,
  SerializedVideo,
} from "@/lib/types";
import { PostWorkoutDebrief } from "./PostWorkoutDebrief";

interface StageItem {
  key: string;
  stageLabel: string;
  video: SerializedVideo;
}

interface YTPlayerInstance {
  loadVideoById: (videoId: string) => void;
  cueVideoById: (videoId: string) => void;
  playVideo: () => void;
  destroy: () => void;
}

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function isSafeYouTubeId(id: string): boolean {
  return YOUTUBE_VIDEO_ID_RE.test(id);
}

interface YTNamespace {
  Player: new (
    element: HTMLElement,
    options: {
      host?: string;
      videoId: string;
      playerVars?: Record<string, number | string>;
      events?: {
        onReady?: () => void;
        onStateChange?: (event: { data: number }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    ENDED: number;
  };
}

interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
    __pathfitYtCallbacks?: Array<() => void>;
  }
}

function loadYouTubeIframeApi(): Promise<YTNamespace> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Browser required"));
  }
  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }

  return new Promise((resolve, reject) => {
    window.__pathfitYtCallbacks = window.__pathfitYtCallbacks ?? [];
    window.__pathfitYtCallbacks.push(() => {
      if (window.YT) {
        resolve(window.YT);
      } else {
        reject(new Error("YouTube player API unavailable"));
      }
    });

    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[src="https://www.youtube.com/iframe_api"]'
    );
    if (!existingScript) {
      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        prevReady?.();
        const queue = window.__pathfitYtCallbacks ?? [];
        window.__pathfitYtCallbacks = [];
        for (const fn of queue) fn();
      };
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      script.onerror = () => {
        script.remove();
        window.__pathfitYtCallbacks = [];
        reject(new Error("Failed to load YouTube player API"));
      };
      document.head.appendChild(script);
    }
  });
}

function buildStages(session: SerializedSession): StageItem[] {
  const items: StageItem[] = [];
  if (session.warmupVideo) {
    items.push({
      key: `warmup-${session.warmupVideo.id}`,
      stageLabel: "1. Warm-Up",
      video: session.warmupVideo,
    });
  }
  session.mainVideos.forEach((video, idx) => {
    const suffix = session.mainVideos.length > 1 ? ` (${idx + 1}/${session.mainVideos.length})` : "";
    items.push({
      key: `main-${idx}-${video.id}`,
      stageLabel: `${session.warmupVideo ? "2." : "1."} Main${suffix}`,
      video,
    });
  });
  if (session.cooldownVideo) {
    const num = session.warmupVideo ? "3." : "2.";
    items.push({
      key: `cooldown-${session.cooldownVideo.id}`,
      stageLabel: `${num} Cool-Down`,
      video: session.cooldownVideo,
    });
  }
  return items;
}

interface WorkoutPlayerProps {
  initialSession: SerializedSession;
}

export function WorkoutPlayer({ initialSession }: WorkoutPlayerProps) {
  const [session, setSession] = useState<SerializedSession>(initialSession);
  const stages = useMemo(() => buildStages(session), [session]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [completedKeys, setCompletedKeys] = useState<Set<string>>(() => new Set());
  const [started, setStarted] = useState(false);
  const [playerReady, setPlayerReady] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [showDebrief, setShowDebrief] = useState(
    initialSession.status === "completed"
  );
  const [wakeStatus, setWakeStatus] = useState<
    "active" | "off" | "unsupported"
  >("off");

  const mountRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YTPlayerInstance | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const activeIndexRef = useRef(activeIndex);
  const stagesRef = useRef(stages);
  const startedRef = useRef(started);

  activeIndexRef.current = activeIndex;
  stagesRef.current = stages;
  startedRef.current = started;

  const activeStage = stages[activeIndex] ?? null;

  const requestWakeLock = useCallback(async () => {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) {
      setWakeStatus("unsupported");
      return;
    }
    try {
      const sentinel = await (
        navigator as Navigator & {
          wakeLock: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
        }
      ).wakeLock.request("screen");
      wakeLockRef.current = sentinel;
      setWakeStatus("active");
      sentinel.addEventListener?.("release", () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
          setWakeStatus("off");
        }
      });
    } catch {
      setWakeStatus("off");
    }
  }, []);

  const releaseWakeLock = useCallback(async () => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel && !sentinel.released) {
      await sentinel.release().catch(() => undefined);
    }
    setWakeStatus((prev) => (prev === "unsupported" ? "unsupported" : "off"));
  }, []);

  useEffect(() => {
    if (typeof navigator !== "undefined" && !("wakeLock" in navigator)) {
      setWakeStatus("unsupported");
    }
    return () => {
      void releaseWakeLock();
    };
  }, [releaseWakeLock]);

  const advanceOrDebrief = useCallback(() => {
    const currentStages = stagesRef.current;
    const idx = activeIndexRef.current;
    const current = currentStages[idx];
    if (current) {
      setCompletedKeys((prev) => {
        const next = new Set(prev);
        next.add(current.key);
        return next;
      });
    }

    if (idx + 1 < currentStages.length) {
      const nextIdx = idx + 1;
      const nextVideo = currentStages[nextIdx].video;
      setActiveIndex(nextIdx);
      if (isSafeYouTubeId(nextVideo.youtubeId)) {
        playerRef.current?.loadVideoById(nextVideo.youtubeId);
      }
    } else {
      setShowDebrief(true);
    }
  }, []);

  // Click-to-load facade: never inject YouTube iframe_api or embed iframe before user plays.
  useEffect(() => {
    if (!started || showDebrief || stages.length === 0 || !mountRef.current) {
      return;
    }
    let cancelled = false;
    const initialVideoId =
      stages[activeIndexRef.current]?.video.youtubeId ?? stages[0].video.youtubeId;
    if (!isSafeYouTubeId(initialVideoId)) {
      setPlayerError("Video link is invalid. Open the session controls to skip or finish.");
      return;
    }

    setPlayerError(null);
    void loadYouTubeIframeApi()
      .then((YT) => {
        if (cancelled || !mountRef.current) return;
        if (playerRef.current) return;

        const targetVideoId =
          stagesRef.current[activeIndexRef.current]?.video.youtubeId ??
          initialVideoId;
        if (!isSafeYouTubeId(targetVideoId)) {
          setPlayerError("Video link is invalid. Skip this stage or complete the session.");
          return;
        }

        playerRef.current = new YT.Player(mountRef.current, {
          host: "https://www.youtube-nocookie.com",
          videoId: targetVideoId,
          playerVars: {
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            autoplay: 1,
          },
          events: {
            onReady: () => {
              if (cancelled) return;
              setPlayerReady(true);
              if (startedRef.current) {
                playerRef.current?.playVideo();
              }
            },
            onStateChange: (event) => {
              if (event.data === YT.PlayerState.ENDED) {
                advanceOrDebrief();
              }
            },
          },
        });
      })
      .catch(() => {
        if (!cancelled) {
          setPlayerError(
            "Unable to load the embedded player. Use the external YouTube link or skip this stage."
          );
        }
      });

    return () => {
      cancelled = true;
      if (playerRef.current) {
        try {
          playerRef.current.destroy();
        } catch {
          // Ignore teardown errors from third-party iframe
        }
        playerRef.current = null;
        setPlayerReady(false);
      }
    };
  }, [started, showDebrief, stages, advanceOrDebrief]);

  function handleStartGesture() {
    setPlayerError(null);
    setStarted(true);
    playerRef.current?.playVideo();
    if (wakeStatus === "off") {
      void requestWakeLock();
    }
  }

  function jumpToStage(targetIndex: number) {
    const target = stages[targetIndex];
    if (!target) return;
    setPlayerError(null);
    setActiveIndex(targetIndex);
    setStarted(true);
    if (playerRef.current && isSafeYouTubeId(target.video.youtubeId)) {
      playerRef.current.loadVideoById(target.video.youtubeId);
    }
    if (wakeStatus === "off") {
      void requestWakeLock();
    }
  }

  function handlePrev() {
    if (activeIndex > 0) {
      jumpToStage(activeIndex - 1);
    }
  }

  function handleSkipOrNext() {
    advanceOrDebrief();
    setStarted(true);
  }

  function handleToggleWakeLock() {
    if (wakeStatus === "unsupported") return;
    if (wakeStatus === "active") {
      void releaseWakeLock();
    } else {
      void requestWakeLock();
    }
  }

  function handleDebriefCompleted(updatedState: SerializedAppState) {
    setSession((prev) => ({
      ...prev,
      status: "completed",
      completedAt: new Date().toISOString(),
    }));
    void updatedState;
  }

  return (
    <div className="player-shell">
      <header className="player-header">
        <div className="player-header-inner">
          <Link href="/" className="btn btn-ghost btn-sm">
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Control Room</span>
          </Link>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className={
                wakeStatus === "active"
                  ? "pill pill-cypress"
                  : wakeStatus === "unsupported"
                    ? "pill"
                    : "pill pill-ochre"
              }
              onClick={handleToggleWakeLock}
              disabled={wakeStatus === "unsupported"}
              title={
                wakeStatus === "unsupported"
                  ? "Screen Wake Lock API is not supported on this browser"
                  : "Toggle screen wake lock"
              }
            >
              {wakeStatus === "active" ? (
                <Monitor size={12} aria-hidden="true" />
              ) : (
                <MonitorOff size={12} aria-hidden="true" />
              )}
              <span>
                {wakeStatus === "active"
                  ? "Screen Awake"
                  : wakeStatus === "unsupported"
                    ? "Unsupported"
                    : "Wake Lock Off"}
              </span>
            </button>

            <span className="pill">
              {formatMinutesLabel(session.totalDurationSec)}
            </span>
          </div>
        </div>
      </header>

      <main className="player-main">
        <div>
          <span className="section-eyebrow">
            7:00 AM Guided Session · {session.scheduledDate}
          </span>
          <h1 className="player-title">{formatSkillLabel(session.skillUsed)}</h1>
        </div>

        {/* 3-Stage Progress Rail */}
        {stages.length > 0 ? (
          <nav className="stage-rail" aria-label="Session stages">
            {stages.map((stage, idx) => {
              const isActive = !showDebrief && idx === activeIndex;
              const isDone = showDebrief || completedKeys.has(stage.key);
              return (
                <button
                  key={stage.key}
                  type="button"
                  className="stage-step"
                  data-state={isActive ? "active" : isDone ? "done" : "upcoming"}
                  onClick={() => {
                    setShowDebrief(false);
                    jumpToStage(idx);
                  }}
                >
                  <div className="stage-step-top">
                    <span>{stage.stageLabel}</span>
                    <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {isDone ? <Check size={12} aria-hidden="true" /> : null}
                      {formatDurationClock(stage.video.durationSec)}
                    </span>
                  </div>
                  <div className="stage-step-title">{stage.video.title}</div>
                  <div className="stage-step-channel">
                    {stage.video.channelName}
                  </div>
                </button>
              );
            })}
          </nav>
        ) : null}

        {showDebrief ? (
          <PostWorkoutDebrief
            session={session}
            onCancel={() => setShowDebrief(false)}
            onCompleted={handleDebriefCompleted}
          />
        ) : stages.length === 0 ? (
          <section className="card card-padded">
            <p style={{ margin: "0 0 16px", color: "var(--ink-secondary)" }}>
              No videos are linked to this session yet. You can still log your
              workout via the debrief below.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowDebrief(true)}
            >
              Complete Session
            </button>
          </section>
        ) : (
          <>
            <div className="video-frame-card">
              {!started && activeStage ? (
                <div
                  className="video-facade"
                  role="region"
                  aria-label="Workout video preview"
                >
                  <span className="pill pill-cypress">
                    {activeStage.stageLabel} ·{" "}
                    {formatDurationClock(activeStage.video.durationSec)}
                  </span>
                  <h2 className="video-facade-title">
                    {activeStage.video.title}
                  </h2>
                  <p className="video-facade-sub">
                    {activeStage.video.channelName} ·{" "}
                    {formatDurationClock(activeStage.video.durationSec)}
                  </p>
                  <div className="video-facade-actions">
                    {isSafeYouTubeId(activeStage.video.youtubeId) ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-lg"
                          onClick={handleStartGesture}
                        >
                          <Play size={17} aria-hidden="true" />
                          <span>Play Video</span>
                        </button>
                        <a
                          href={`https://www.youtube.com/watch?v=${encodeURIComponent(activeStage.video.youtubeId)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-secondary btn-lg"
                        >
                          <ExternalLink size={15} aria-hidden="true" />
                          <span>Open on YouTube</span>
                        </a>
                      </>
                    ) : (
                      <p className="video-facade-privacy" role="alert">
                        This video identifier is invalid. Skip to the next stage
                        or finish the session.
                      </p>
                    )}
                  </div>
                  <p className="video-facade-privacy">
                    Privacy-enhanced embed (youtube-nocookie.com) loads only
                    after you press play.
                  </p>
                </div>
              ) : (
                <div className="video-aspect">
                  <div className="video-mount-host">
                    <div ref={mountRef} className="video-mount" />
                  </div>
                  {playerError ? (
                    <div className="video-loading-overlay" role="alert">
                      <p className="video-facade-sub">{playerError}</p>
                      {activeStage &&
                      isSafeYouTubeId(activeStage.video.youtubeId) ? (
                        <a
                          href={`https://www.youtube.com/watch?v=${encodeURIComponent(activeStage.video.youtubeId)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-secondary btn-sm"
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                          <span>Open on YouTube</span>
                        </a>
                      ) : null}
                    </div>
                  ) : !playerReady ? (
                    <div className="video-loading-overlay" role="status">
                      <span className="pill pill-cypress">
                        Loading player…
                      </span>
                      <p className="video-facade-privacy">
                        Connecting to youtube-nocookie.com
                      </p>
                    </div>
                  ) : null}
                </div>
              )}
            </div>

            <div className="player-controls">
              <div className="player-controls-group">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handlePrev}
                  disabled={activeIndex === 0}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                  <span>Previous</span>
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleSkipOrNext}
                >
                  <SkipForward size={14} aria-hidden="true" />
                  <span>Skip Stage</span>
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleSkipOrNext}
                >
                  <span>
                    {activeIndex + 1 < stages.length ? "Next Stage" : "To Debrief"}
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>

                {activeStage && isSafeYouTubeId(activeStage.video.youtubeId) ? (
                  <a
                    href={`https://www.youtube.com/watch?v=${encodeURIComponent(activeStage.video.youtubeId)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-ghost btn-sm"
                    title="Open current video directly on YouTube"
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>YouTube</span>
                  </a>
                ) : null}
              </div>

              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowDebrief(true)}
              >
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>Complete Session</span>
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
