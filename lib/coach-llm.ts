import { z } from "zod";
import { getLlmMode, getOllamaBaseUrl, getOllamaModel } from "./env";
import { isLoopbackUrl, readBoundedJson } from "./security";

export interface CoachLlmInput {
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  format?: "json" | "text";
  timeoutMs?: number;
}

export interface CoachLlmResult {
  ok: boolean;
  text: string;
  source: "ollama" | "deterministic";
  errorCode?: string;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 120_000;
const MAX_OLLAMA_RESPONSE_BYTES = 512 * 1024;
const MAX_MESSAGE_COUNT = 24;

const ollamaChatResponseSchema = z.object({
  message: z.object({
    role: z.string().optional(),
    content: z.string(),
  }),
});

function resolveTimeoutMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(Math.round(raw), MAX_TIMEOUT_MS));
}

function sanitizeErrorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const name = "name" in err && typeof err.name === "string" ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return "timeout";
    }
    const cause =
      "cause" in err && err.cause && typeof err.cause === "object"
        ? (err.cause as { code?: unknown })
        : null;
    if (cause?.code === "ECONNREFUSED") {
      return "connection_refused";
    }
    if (cause?.code === "ECONNRESET") {
      return "connection_reset";
    }
    if (cause?.code === "ENOTFOUND") {
      return "host_not_found";
    }
  }
  return "network_error";
}

/**
 * Generates an optional coach reply from strictly loopback-only local Ollama.
 * - Never sends a `tools` field to Ollama (zero-tool phrasing architecture).
 * - Never makes network calls when `PATHFIT_LLM_MODE=none`.
 * - Rejects non-loopback `OLLAMA_BASE_URL` values without fetching.
 * - Enforces `redirect: "error"`, timeout, 512 KB byte cap, and Zod parsing.
 * - Never throws and never leaks raw `err.message`, URLs, or PHI.
 */
export async function generateCoachReply(
  input: CoachLlmInput
): Promise<CoachLlmResult> {
  if (getLlmMode() !== "ollama") {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: "llm_disabled",
    };
  }

  const baseUrl = getOllamaBaseUrl();
  if (!isLoopbackUrl(baseUrl)) {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: "non_loopback_ollama_url",
    };
  }

  const model = getOllamaModel();
  const timeoutMs = resolveTimeoutMs(input.timeoutMs);

  // Strictly allow only "user" and "assistant" roles in history (system prompt is pinned separately).
  const safeMessages: Array<{
    role: "system" | "user" | "assistant";
    content: string;
  }> = [{ role: "system", content: input.systemPrompt }];

  for (const msg of input.messages.slice(-MAX_MESSAGE_COUNT)) {
    if (msg.role === "user" || msg.role === "assistant") {
      safeMessages.push({
        role: msg.role,
        content: String(msg.content),
      });
    }
  }

  // Deliberately omit any `tools` key so local Ollama operates in zero-tool mode.
  const requestBody: {
    model: string;
    stream: false;
    messages: Array<{
      role: "system" | "user" | "assistant";
      content: string;
    }>;
    format?: "json";
  } = {
    model,
    stream: false,
    messages: safeMessages,
  };
  if (input.format === "json") {
    requestBody.format = "json";
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(requestBody),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: sanitizeErrorCode(err),
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: `ollama_http_${response.status}`,
    };
  }

  const jsonResult = await readBoundedJson(response, MAX_OLLAMA_RESPONSE_BYTES);
  if (!jsonResult.ok) {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: jsonResult.reason,
    };
  }

  const parsed = ollamaChatResponseSchema.safeParse(jsonResult.data);
  if (!parsed.success) {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: "malformed_response",
    };
  }

  const text = parsed.data.message.content.trim();
  if (!text) {
    return {
      ok: false,
      text: "",
      source: "deterministic",
      errorCode: "empty_response",
    };
  }

  return {
    ok: true,
    text,
    source: "ollama",
  };
}
