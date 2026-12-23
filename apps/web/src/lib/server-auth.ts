import { NextResponse } from "next/server";
import { verifyTailscaleOwner, type OwnerIdentity } from "../../../../lib/auth";
import {
  hasJsonContentType,
  NO_STORE_HEADERS,
  verifySameOriginRequest,
} from "../../../../lib/security";

export type { OwnerIdentity };

export function noStoreJson<T>(data: T, init?: ResponseInit): NextResponse {
  const headers = new Headers(init?.headers);
  for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(key, value);
  }
  return NextResponse.json(data, {
    ...init,
    headers,
  });
}

/**
 * Logs only context + error class name (never raw err.message, URLs, tokens, or PHI).
 */
export function logServerError(context: string, err: unknown): void {
  const errName = err instanceof Error ? err.name : "UnknownError";
  console.error(`[pathfit] ${context} failed (${errName})`);
}

export function requireOwnerAuthResult(headers: Headers) {
  return verifyTailscaleOwner(headers);
}

export function requireOwnerSession(headers: Headers): OwnerIdentity | null {
  const result = verifyTailscaleOwner(headers);
  return result.ok ? result.owner : null;
}

/**
 * Guards state-changing routes with:
 * 1. Fail-closed same-origin CSRF verification (Sec-Fetch-Site -> Origin -> Referer)
 * 2. Fail-closed Tailscale Serve owner authentication + Host validation
 * 3. Content-Type: application/json (415) unless `allowEmptyBody` is set and body is empty
 */
export function requireOwnerMutation(
  request: Request,
  options?: { allowEmptyBody?: boolean }
): { owner: OwnerIdentity } | { response: NextResponse } {
  if (!verifySameOriginRequest(request)) {
    return {
      response: noStoreJson(
        { error: "Cross-origin request blocked" },
        { status: 403 }
      ),
    };
  }

  const authResult = verifyTailscaleOwner(request.headers);
  if (!authResult.ok) {
    return {
      response: noStoreJson(
        { error: authResult.error },
        { status: authResult.status }
      ),
    };
  }

  const isJson = hasJsonContentType(request);
  if (!isJson) {
    if (!options?.allowEmptyBody) {
      return {
        response: noStoreJson(
          { error: "Content-Type must be application/json" },
          { status: 415 }
        ),
      };
    }

    const rawContentType = request.headers.get("content-type")?.trim();
    const contentLengthHeader = request.headers.get("content-length")?.trim();
    const declaredLen = contentLengthHeader
      ? Number.parseInt(contentLengthHeader, 10)
      : 0;
    const hasTransferEncoding = Boolean(
      request.headers.get("transfer-encoding")?.trim()
    );
    if (
      rawContentType ||
      (Number.isFinite(declaredLen) && declaredLen > 0) ||
      hasTransferEncoding
    ) {
      return {
        response: noStoreJson(
          { error: "Content-Type must be application/json" },
          { status: 415 }
        ),
      };
    }
  }

  return { owner: authResult.owner };
}
