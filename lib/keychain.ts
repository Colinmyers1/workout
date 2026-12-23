import { execFileSync } from "node:child_process";
import { isHostedOrProductionEnv } from "./env";

export const KEYCHAIN_SERVICES = {
  garminKey: "pathfit-garmin-key",
  youtubeKey: "pathfit-youtube-key",
  vapidPublic: "pathfit-vapid-public",
  vapidPrivate: "pathfit-vapid-private",
} as const;

const SAFE_KEYCHAIN_NAME_RE = /^[A-Za-z0-9._-]+$/;

export interface ReadSecretOptions {
  envVar: string;
  keychainService: string;
  keychainAccount?: string;
}

function readFromMacOsKeychain(opts: ReadSecretOptions): string | null {
  if (process.platform !== "darwin") {
    return null;
  }

  const service = opts.keychainService.trim();
  const account = (opts.keychainAccount ?? "owner").trim();
  if (
    !SAFE_KEYCHAIN_NAME_RE.test(service) ||
    !SAFE_KEYCHAIN_NAME_RE.test(account) ||
    service.startsWith("-") ||
    account.startsWith("-")
  ) {
    return null;
  }

  try {
    const raw = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    const trimmed = raw.replace(/\r?\n$/, "").trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Reads a secret using macOS Keychain (`/usr/bin/security find-generic-password`)
 * first in macOS production/hosted environments, with env-var fallback for tests,
 * local dev, and Linux. Uses execFileSync with a static argument array (never shell
 * interpolation) and never logs secret values or stderr.
 */
export function readSecret(opts: ReadSecretOptions): string | null {
  const fromEnvRaw = process.env[opts.envVar]?.trim();
  const fromEnv = fromEnvRaw && fromEnvRaw.length > 0 ? fromEnvRaw : null;

  if (process.platform === "darwin" && isHostedOrProductionEnv()) {
    return readFromMacOsKeychain(opts) ?? fromEnv;
  }

  if (fromEnv) {
    return fromEnv;
  }

  return readFromMacOsKeychain(opts);
}
