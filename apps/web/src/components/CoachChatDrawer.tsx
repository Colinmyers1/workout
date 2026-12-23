"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ExternalLink,
  Loader2,
  RotateCcw,
  Send,
  Square,
  X,
} from "lucide-react";
import type { ProposedAction, SerializedChatMessage } from "@/lib/types";

export interface CoachChatDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  onDashboardUpdated: () => Promise<void> | void;
  initialPrompt?: string | null;
  onConsumeInitialPrompt?: () => void;
}

const QUICK_PROMPTS = [
  "What should I train today based on sleep and HRV?",
  "Give me a 10-minute streak-saver session",
  "Move today's workout to tonight",
  "Run Day-0 onboarding and OKR setup",
] as const;

const SAFE_SESSION_LINK_RE = /^\/s\/[A-Za-z0-9_-]{4,80}$/;

function createLocalConversationId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `conv-${crypto.randomUUID()}`;
  }
  return `conv-${Date.now().toString(36)}`;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof DOMException && err.name === "AbortError"
  ) || (err instanceof Error && err.name === "AbortError");
}

function formatPreviewValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "none";
  }
  if (typeof value === "string") {
    return value === "" ? "(empty)" : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatActionLabel(type: ProposedAction["type"]): string {
  switch (type) {
    case "update_athlete_profile":
      return "Profile Update";
    case "save_baseline":
      return "Baseline Snapshot";
    case "upsert_okr":
      return "OKR Draft";
    case "log_benchmark":
      return "Benchmark Entry";
  }
}

interface ProposalCardProps {
  messageId: string;
  action: ProposedAction;
  status: SerializedChatMessage["actionStatus"];
  isPendingDecision: boolean;
  onDecide: (messageId: string, decision: "confirm" | "reject") => void;
}

function ProposalCard({
  messageId,
  action,
  status,
  isPendingDecision,
  onDecide,
}: ProposalCardProps) {
  const keys = Array.from(
    new Set([
      ...Object.keys(action.before ?? {}),
      ...Object.keys(action.after),
    ])
  );

  const badgeStyle =
    status === "confirmed"
      ? { background: "var(--sage-wash)", color: "var(--cypress)" }
      : status === "rejected"
        ? { background: "var(--clay-wash)", color: "var(--clay)" }
        : { background: "var(--ochre-wash)", color: "#7d4716" };

  const statusText =
    status === "confirmed"
      ? "Confirmed"
      : status === "rejected"
        ? "Rejected"
        : "Pending approval";

  return (
    <div
      style={{
        marginTop: 10,
        padding: 12,
        borderRadius: "var(--radius-sm)",
        border: "1px solid var(--border)",
        background: "var(--bg-recessed)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <span className="mono" style={{ fontSize: 11, fontWeight: 500 }}>
          {formatActionLabel(action.type)}
        </span>
        <span className="pill" style={badgeStyle}>
          {statusText}
        </span>
      </div>

      <p style={{ margin: 0, fontSize: 13, fontWeight: 500 }}>
        {action.summary}
      </p>

      {keys.length > 0 ? (
        <div
          className="mono"
          style={{
            fontSize: 11,
            display: "flex",
            flexDirection: "column",
            gap: 4,
            color: "var(--ink-secondary)",
            wordBreak: "break-word",
          }}
        >
          {keys.map((key) => {
            const beforeVal = action.before ? action.before[key] : null;
            const afterVal = action.after[key];
            return (
              <div key={key}>
                <span style={{ color: "var(--ink-primary)" }}>{key}:</span>{" "}
                <span>{formatPreviewValue(beforeVal)}</span>
                {" -> "}
                <strong style={{ color: "var(--ink-primary)" }}>
                  {formatPreviewValue(afterVal)}
                </strong>
              </div>
            );
          })}
        </div>
      ) : null}

      {status === "pending" ? (
        <div style={{ display: "flex", gap: 8, marginTop: 2 }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={isPendingDecision}
            onClick={() => onDecide(messageId, "confirm")}
          >
            <Check size={13} aria-hidden="true" />
            <span>Confirm</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={isPendingDecision}
            onClick={() => onDecide(messageId, "reject")}
          >
            <X size={13} aria-hidden="true" />
            <span>Reject</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function CoachChatDrawer({
  isOpen,
  onClose,
  onDashboardUpdated,
  initialPrompt,
  onConsumeInitialPrompt,
}: CoachChatDrawerProps) {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<SerializedChatMessage[]>([]);
  const [createdSessionsByMsg, setCreatedSessionsByMsg] = useState<
    Record<string, { id: string; url: string }>
  >({});
  const [draft, setDraft] = useState("");
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const hasLoadedHistoryRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastConsumedRef = useRef<string | null>(null);

  const abortActiveRequest = useCallback(() => {
    requestSeqRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  // Abort any in-flight request when the drawer closes or unmounts (NEW-4).
  useEffect(() => {
    if (!isOpen) {
      abortActiveRequest();
      setIsBusy(false);
      setIsLoadingHistory(false);
      lastConsumedRef.current = null;
      return;
    }

    inputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      abortActiveRequest();
    };
  }, [isOpen, onClose, abortActiveRequest]);

  // Load persisted conversation from SQLite once when opened.
  useEffect(() => {
    if (!isOpen || hasLoadedHistoryRef.current) return;
    hasLoadedHistoryRef.current = true;

    let didComplete = false;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++requestSeqRef.current;
    setIsLoadingHistory(true);
    setErrorText(null);

    const query = conversationId
      ? `?conversationId=${encodeURIComponent(conversationId)}`
      : "";

    void (async () => {
      try {
        const res = await fetch(`/api/chat${query}`, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
          cache: "no-store",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          conversationId: string;
          messages: SerializedChatMessage[];
        };
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          if (!didComplete && !abortControllerRef.current) {
            hasLoadedHistoryRef.current = false;
          }
          return;
        }
        didComplete = true;
        if (data.conversationId && data.conversationId !== "default") {
          setConversationId(data.conversationId);
        }
        setMessages(Array.isArray(data.messages) ? data.messages : []);
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          seq !== requestSeqRef.current
        ) {
          if (!didComplete && !abortControllerRef.current) {
            hasLoadedHistoryRef.current = false;
          }
          return;
        }
        hasLoadedHistoryRef.current = false;
        setErrorText("Could not load chat history.");
      } finally {
        if (seq === requestSeqRef.current) {
          abortControllerRef.current = null;
          setIsLoadingHistory(false);
        }
      }
    })();

    return () => {
      if (abortControllerRef.current === controller) {
        controller.abort();
        abortControllerRef.current = null;
      }
      if (!didComplete) {
        hasLoadedHistoryRef.current = false;
      }
    };
  }, [isOpen, conversationId]);

  useEffect(() => {
    if (!isOpen || !initialPrompt) return;
    if (lastConsumedRef.current === initialPrompt) return;
    lastConsumedRef.current = initialPrompt;
    setDraft(initialPrompt);
    onConsumeInitialPrompt?.();
  }, [isOpen, initialPrompt, onConsumeInitialPrompt]);

  useEffect(() => {
    if (!isOpen) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [isOpen, messages.length, isBusy]);

  if (!isOpen) return null;

  async function sendPrompt(text: string) {
    const trimmed = text.trim();
    if (!trimmed || isBusy || isLoadingHistory) return;

    const activeConvId = conversationId ?? createLocalConversationId();
    if (!conversationId) {
      setConversationId(activeConvId);
    }

    const optimisticId = `local-${Date.now()}-${requestSeqRef.current + 1}`;
    const optimisticUser: SerializedChatMessage = {
      id: optimisticId,
      conversationId: activeConvId,
      role: "user",
      content: trimmed,
      proposedAction: null,
      actionStatus: "none",
      createdAt: new Date().toISOString(),
    };

    setDraft("");
    setErrorText(null);
    setMessages((prev) => [...prev, optimisticUser]);
    setIsBusy(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++requestSeqRef.current;

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          conversationId: activeConvId,
          message: trimmed,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errPayload = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(errPayload?.error || "Coach request failed");
      }

      const data = (await res.json()) as {
        conversationId: string;
        assistantMessage: SerializedChatMessage;
        createdSession?: { id: string; url: string } | null;
        dashboardUpdated: boolean;
      };

      if (controller.signal.aborted || seq !== requestSeqRef.current) {
        return;
      }

      setConversationId(data.conversationId);
      setMessages((prev) => [...prev, data.assistantMessage]);

      if (
        data.createdSession &&
        SAFE_SESSION_LINK_RE.test(data.createdSession.url)
      ) {
        setCreatedSessionsByMsg((prev) => ({
          ...prev,
          [data.assistantMessage.id]: data.createdSession as {
            id: string;
            url: string;
          },
        }));
      }

      if (data.dashboardUpdated) {
        await onDashboardUpdated();
      }
    } catch (err) {
      if (
        isAbortError(err) ||
        controller.signal.aborted ||
        seq !== requestSeqRef.current
      ) {
        return;
      }
      setErrorText(
        err instanceof Error ? err.message : "Could not reach coach."
      );
    } finally {
      if (seq === requestSeqRef.current) {
        abortControllerRef.current = null;
        setIsBusy(false);
      }
    }
  }

  async function handleConfirmDecision(
    messageId: string,
    decision: "confirm" | "reject"
  ) {
    if (confirmingId) return;
    setConfirmingId(messageId);
    setErrorText(null);

    try {
      const res = await fetch("/api/chat/confirm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ messageId, decision }),
      });

      if (!res.ok) {
        const errPayload = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(errPayload?.error || "Could not update proposal");
      }

      const data = (await res.json()) as {
        message: SerializedChatMessage;
        dashboardUpdated: boolean;
      };

      setMessages((prev) =>
        prev.map((m) => (m.id === data.message.id ? data.message : m))
      );

      if (data.dashboardUpdated) {
        await onDashboardUpdated();
      }
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : "Could not apply decision."
      );
    } finally {
      setConfirmingId(null);
    }
  }

  async function handleNewConversation() {
    const previousId = conversationId;
    abortActiveRequest();
    hasLoadedHistoryRef.current = true;
    setIsBusy(false);
    setIsLoadingHistory(false);
    setErrorText(null);
    setMessages([]);
    setCreatedSessionsByMsg({});
    setConversationId(createLocalConversationId());

    if (previousId) {
      try {
        await fetch(
          `/api/chat?conversationId=${encodeURIComponent(previousId)}`,
          { method: "DELETE" }
        );
      } catch {
        // Non-fatal: local state is already reset to a fresh conversation ID.
      }
    }
  }

  function handleCancel() {
    abortActiveRequest();
    setIsBusy(false);
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendPrompt(draft);
  }

  return (
    <>
      <div className="backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="coach-drawer-title"
      >
        <header className="drawer-header">
          <div>
            <span className="section-eyebrow">PathFit Coach · Local</span>
            <h2
              id="coach-drawer-title"
              className="display"
              style={{ margin: 0, fontSize: 24, lineHeight: 1.1 }}
            >
              Stoic Counsel
            </h2>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleNewConversation()}
              title="Start new conversation"
              aria-label="Start new conversation"
            >
              <RotateCcw size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onClose}
              aria-label="Close coach drawer"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div ref={scrollRef} className="drawer-body">
          {errorText ? (
            <div
              className="form-error"
              role="alert"
              style={{ display: "flex", gap: 8 }}
            >
              <AlertCircle
                size={16}
                style={{ flexShrink: 0, marginTop: 2 }}
                aria-hidden="true"
              />
              <span>{errorText}</span>
            </div>
          ) : null}

          {isLoadingHistory && messages.length === 0 ? (
            <div
              className="mono"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 11,
                color: "var(--ink-muted)",
              }}
            >
              <Loader2 size={12} className="spin" aria-hidden="true" />
              <span>Loading conversation…</span>
            </div>
          ) : messages.length === 0 ? (
            <div>
              <p
                style={{
                  margin: "0 0 12px",
                  fontSize: 14,
                  color: "var(--ink-secondary)",
                }}
              >
                Ask for a session swap, Garmin readiness check, or 90-day OKR
                calibration. Profile, baseline, OKR, and benchmark changes
                always ask for your confirmation.
              </p>
              <div className="chat-chips">
                {QUICK_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="chat-chip"
                    onClick={() => void sendPrompt(prompt)}
                    disabled={isBusy || isLoadingHistory}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((message) => {
              const linkedSession = createdSessionsByMsg[message.id];
              return (
                <div
                  key={message.id}
                  className={
                    message.role === "user"
                      ? "chat-bubble chat-bubble-user"
                      : "chat-bubble chat-bubble-assistant"
                  }
                >
                  <p>{message.content}</p>

                  {linkedSession &&
                  SAFE_SESSION_LINK_RE.test(linkedSession.url) ? (
                    <div style={{ marginTop: 8 }}>
                      <Link
                        href={linkedSession.url}
                        className="btn btn-sage btn-sm"
                        style={{ display: "inline-flex" }}
                      >
                        <span>Open Workout Player</span>
                        <ExternalLink size={12} aria-hidden="true" />
                      </Link>
                    </div>
                  ) : null}

                  {message.role === "assistant" && message.proposedAction ? (
                    <ProposalCard
                      messageId={message.id}
                      action={message.proposedAction}
                      status={message.actionStatus}
                      isPendingDecision={confirmingId === message.id}
                      onDecide={(id, decision) =>
                        void handleConfirmDecision(id, decision)
                      }
                    />
                  ) : null}
                </div>
              );
            })
          )}

          {isBusy ? (
            <div
              className="mono"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 11,
                color: "var(--ink-muted)",
              }}
            >
              <Loader2 size={12} className="spin" aria-hidden="true" />
              <span>Consulting telemetry &amp; training rules…</span>
            </div>
          ) : null}
        </div>

        <footer className="drawer-footer">
          <form className="chat-form" onSubmit={handleSubmit}>
            <label htmlFor="coach-chat-input" className="sr-only">
              Message PathFit Coach
            </label>
            <textarea
              ref={inputRef}
              id="coach-chat-input"
              className="field-textarea"
              style={{ minHeight: 44, maxHeight: 120 }}
              rows={1}
              placeholder="Ask your coach anything…"
              value={draft}
              disabled={isLoadingHistory}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendPrompt(draft);
                }
              }}
            />
            {isBusy ? (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ height: 44, padding: "0 14px" }}
                onClick={handleCancel}
                aria-label="Cancel response"
              >
                <Square size={14} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="submit"
                className="btn btn-primary"
                style={{ height: 44, padding: "0 16px" }}
                disabled={isLoadingHistory || draft.trim().length === 0}
                aria-label="Send message"
              >
                <Send size={14} aria-hidden="true" />
              </button>
            )}
          </form>
        </footer>
      </aside>
    </>
  );
}
