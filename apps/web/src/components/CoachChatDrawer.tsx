"use client";

import { useEffect, useRef, useState } from "react";
import { useEveAgent, type EveMessagePart } from "eve/react";
import {
  AlertCircle,
  Loader2,
  RotateCcw,
  Send,
  Square,
  Wrench,
  X,
} from "lucide-react";

interface CoachChatDrawerProps {
  open: boolean;
  onClose: () => void;
  initialPrompt?: string | null;
  onConsumeInitialPrompt?: () => void;
}

const QUICK_PROMPTS = [
  "Run Day-0 Onboarding",
  "Adjust today for sore shoulders",
  "Review OKR pacing",
];

function formatError(err: unknown): string {
  if (!err) return "";
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && "message" in err && err.message) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function toolStateColor(state: string): string {
  if (state === "completed") return "var(--cypress)";
  if (state === "failed" || state === "rejected" || state === "cancelled") {
    return "var(--clay)";
  }
  return "var(--ochre)";
}

function renderPart(part: EveMessagePart, index: number) {
  if (part.type === "text") {
    return (
      <p key={part.id ?? `text-${index}`}>{part.text}</p>
    );
  }

  if (part.type === "tool") {
    if (part.hidden) return null;
    return (
      <div
        key={part.callId}
        className="tool-badge"
        title={`Tool ${part.name} — ${part.state}`}
      >
        <span
          className="pill-dot"
          style={{ background: toolStateColor(part.state) }}
        />
        <Wrench size={11} aria-hidden="true" />
        <span>{part.label || part.name}</span>
        <span style={{ opacity: 0.7 }}>{part.state}</span>
      </div>
    );
  }

  if (part.type === "reasoning") {
    return (
      <details
        key={part.id ?? `reason-${index}`}
        style={{
          fontSize: 12,
          color: "var(--ink-muted)",
          marginBottom: 6,
        }}
      >
        <summary style={{ cursor: "pointer" }}>Coach notes</summary>
        <p style={{ marginTop: 4 }}>{part.text}</p>
      </details>
    );
  }

  if (part.type === "interaction") {
    return (
      <div
        key={`inter-${index}`}
        className="tool-badge"
        style={{ background: "var(--ochre-wash)", color: "#7d4716" }}
      >
        Action requested — open full session to respond.
      </div>
    );
  }

  return null;
}

export function CoachChatDrawer({
  open,
  onClose,
  initialPrompt,
  onConsumeInitialPrompt,
}: CoachChatDrawerProps) {
  const agent = useEveAgent({
    followWhile: () => open,
  });
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastConsumedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !initialPrompt) return;
    if (lastConsumedRef.current === initialPrompt) return;
    lastConsumedRef.current = initialPrompt;
    setDraft(initialPrompt);
    onConsumeInitialPrompt?.();
  }, [open, initialPrompt, onConsumeInitialPrompt]);

  useEffect(() => {
    if (!open) {
      lastConsumedRef.current = null;
      return;
    }
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, agent.messages.length, agent.status]);

  if (!open) return null;

  const isResuming = agent.status === "resuming";
  const isBusy = agent.status === "busy";
  const errorText = formatError(agent.error);

  async function sendPrompt(text: string) {
    const trimmed = text.trim();
    if (!trimmed || isResuming) return;
    setDraft("");
    try {
      await agent.send(trimmed);
    } catch {
      // Handled via agent.error state from useEveAgent
    }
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
            <span className="section-eyebrow">PathFit Coach · eve</span>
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
              onClick={() => agent.newSession()}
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
            <div className="form-error" role="alert" style={{ display: "flex", gap: 8 }}>
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
              <div>
                <strong>Coach service unreachable.</strong>
                <div style={{ marginTop: 2, opacity: 0.9 }}>
                  {errorText}. When running locally, start the eve agent service so{" "}
                  <code>/eve/v1/*</code> is mounted.
                </div>
              </div>
            </div>
          ) : null}

          {agent.messages.length === 0 ? (
            <div>
              <p style={{ margin: "0 0 12px", fontSize: 14, color: "var(--ink-secondary)" }}>
                Ask for a session swap, Garmin readiness check, or 90-day OKR calibration.
              </p>
              <div className="chat-chips">
                {QUICK_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="chat-chip"
                    onClick={() => void sendPrompt(prompt)}
                    disabled={isResuming}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            agent.messages.map((message) => (
              <div
                key={message.id}
                className={
                  message.role === "user"
                    ? "chat-bubble chat-bubble-user"
                    : "chat-bubble chat-bubble-assistant"
                }
              >
                {message.parts.map((part, idx) => renderPart(part, idx))}
              </div>
            ))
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
              disabled={isResuming}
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
                onClick={() => void agent.cancel()}
                aria-label="Cancel response"
              >
                <Square size={14} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="submit"
                className="btn btn-primary"
                style={{ height: 44, padding: "0 16px" }}
                disabled={isResuming || draft.trim().length === 0}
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
