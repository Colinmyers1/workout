import { createHash, timingSafeEqual } from "node:crypto";
import { getAllowedOwnerEmail, isDevBypassAuthEnabled } from "./env";
import {
  isAllowedHostHeader,
  isLoopbackHostname,
  parseHostHeaderHostname,
} from "./security";

export interface OwnerIdentity {
  email: string;
  via: "tailscale" | "dev_bypass";
}

function sha256Equal(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Fail-closed Tailscale Serve owner authentication (Option A, replaces Better Auth).
 *
 * 1. Validates Host header against strict loopback OR configured APP_BASE_URL host.
 * 2. Allows dev bypass ONLY when !isHostedOrProductionEnv(), APP_BASE_URL is loopback,
 *    PATHFIT_DEV_BYPASS_AUTH === "1", AND request Host header is strictly loopback.
 * 3. Otherwise requires PATHFIT_OWNER_EMAIL configured and constant-time SHA-256 match
 *    with trimmed/lowercased `Tailscale-User-Login`. Rejects duplicate/comma-joined headers.
 */
export function verifyTailscaleOwner(
  headers: Headers
):
  | { ok: true; owner: OwnerIdentity }
  | { ok: false; status: 401 | 403; error: string } {
  const hostHeader = headers.get("host");
  const configuredBase = process.env.APP_BASE_URL?.trim() || undefined;

  if (hostHeader !== null) {
    if (!isAllowedHostHeader(hostHeader, configuredBase)) {
      return { ok: false, status: 403, error: "Invalid Host header" };
    }
  }

  // Dev bypass applies ONLY when no explicit Tailscale-User-Login header is supplied,
  // and Host header is present AND strictly loopback (prevents *.ts.net or missing-Host bypass).
  if (isDevBypassAuthEnabled() && headers.get("tailscale-user-login") === null) {
    const hostname = parseHostHeaderHostname(hostHeader);
    if (hostname && isLoopbackHostname(hostname)) {
      return {
        ok: true,
        owner: {
          email: getAllowedOwnerEmail() ?? "dev@pathfit.local",
          via: "dev_bypass",
        },
      };
    }
  }

  const expectedEmail = getAllowedOwnerEmail();
  if (!expectedEmail) {
    return {
      ok: false,
      status: 401,
      error: "Owner authentication is not configured",
    };
  }

  const rawLogin = headers.get("tailscale-user-login");
  if (!rawLogin || !rawLogin.trim()) {
    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
    };
  }

  const normalizedLogin = rawLogin.trim().toLowerCase();
  if (normalizedLogin.includes(",") || /\s/.test(normalizedLogin)) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden",
    };
  }

  if (!sha256Equal(normalizedLogin, expectedEmail)) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden",
    };
  }

  return {
    ok: true,
    owner: {
      email: expectedEmail,
      via: "tailscale",
    },
  };
}
