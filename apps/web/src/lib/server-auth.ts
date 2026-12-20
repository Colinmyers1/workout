import { NextResponse } from "next/server";
import {
  isInternalSecretValid,
  verifyOwnerSession,
  type OwnerSession,
} from "../../../../lib/auth";
import {
  getAllowedOwnerEmail,
  isDevBypassAuthEnabled,
  isHostedOrProductionEnv,
} from "../../../../lib/env";
import {
  NO_STORE_HEADERS,
  verifySameOriginRequest,
} from "../../../../lib/security";

export type { OwnerSession };

export function isLocalDevBypassActive(): boolean {
  return isDevBypassAuthEnabled();
}

export function isDemoFallbackAllowed(): boolean {
  return !isHostedOrProductionEnv() && !process.env.DATABASE_URL?.trim();
}

export function noStoreJson(data: unknown, init?: ResponseInit): NextResponse {
  const headers = new Headers(init?.headers);
  for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(key, value);
  }
  return NextResponse.json(data, {
    ...init,
    headers,
  });
}

export function logServerError(context: string, err: unknown): void {
  const errName = err instanceof Error ? err.name : "UnknownError";
  console.error(`[pathfit] ${context} failed (${errName})`);
}

export async function requireOwnerSession(
  headers: Headers
): Promise<OwnerSession | null> {
  if (isLocalDevBypassActive()) {
    return {
      userId: "dev-owner",
      email: getAllowedOwnerEmail() ?? "dev@pathfit.local",
      name: "PathFit Dev Owner",
    };
  }

  return verifyOwnerSession(headers);
}

export async function requireOwnerMutation(
  request: Request
): Promise<
  | { authorized: true; session: OwnerSession }
  | { authorized: false; response: NextResponse }
> {
  if (!verifySameOriginRequest(request)) {
    return {
      authorized: false,
      response: noStoreJson(
        { error: "Cross-origin request blocked" },
        { status: 403 }
      ),
    };
  }

  const session = await requireOwnerSession(request.headers);
  if (!session) {
    return {
      authorized: false,
      response: noStoreJson({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  return { authorized: true, session };
}

export async function requireOwnerOrInternalSecret(
  request: Request
): Promise<
  | { authorized: true; via: "internal" | "session"; session: OwnerSession | null }
  | { authorized: false; status: 401 | 403; error: string }
> {
  if (isInternalSecretValid(request)) {
    return { authorized: true, via: "internal", session: null };
  }

  const session = await requireOwnerSession(request.headers);
  if (session) {
    if (!verifySameOriginRequest(request)) {
      return {
        authorized: false,
        status: 403,
        error: "Cross-origin request blocked",
      };
    }
    return { authorized: true, via: "session", session };
  }

  return { authorized: false, status: 401, error: "Unauthorized" };
}
