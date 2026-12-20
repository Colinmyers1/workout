import {
  isInternalSecretValid,
  verifyOwnerSession,
  type OwnerSession,
} from "../../../../lib/auth";
import { getAllowedOwnerEmail } from "../../../../lib/env";

export type { OwnerSession };

export function isLocalDevBypassActive(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.PATHFIT_DEV_BYPASS_AUTH === "1"
  );
}

export function isDemoFallbackAllowed(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    !process.env.DATABASE_URL?.trim()
  );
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

export async function requireOwnerOrInternalSecret(
  request: Request
): Promise<
  | { authorized: true; via: "internal" | "session"; session: OwnerSession | null }
  | { authorized: false }
> {
  if (isInternalSecretValid(request)) {
    return { authorized: true, via: "internal", session: null };
  }

  const session = await requireOwnerSession(request.headers);
  if (session) {
    return { authorized: true, via: "session", session };
  }

  return { authorized: false };
}
