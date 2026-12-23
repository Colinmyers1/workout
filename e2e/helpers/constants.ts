import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

export const OWNER_EMAIL = "owner@example.com";
export const INTRUDER_EMAIL = "intruder@example.com";
export const TEST_GARMIN_API_KEY = "garmin-personal-test-key-0123456789";
export const TEST_YOUTUBE_API_KEY = "yt-test-api-key-0123456789";

export const VALID_DATES = [
  "2026-01-15",
  "2026-02-28",
  "2026-03-08",
  "2026-11-01",
  "2024-02-29",
] as const;

export const INVALID_DATES = [
  "2026-02-29",
  "2026-04-31",
  "2026-99-99",
  "0000-01-01",
  "2026-13-01",
  "2026-00-10",
  "2101-01-01",
] as const;

export const PHI_CANARY_STRINGS = [
  "left knee pain",
  "32",
  "4.9",
  "185.0",
  "vo2Max",
  "restingHr",
  "Secret Park Loop",
  "Sore Legs Secret Park Loop",
  "lower back tightness",
] as const;

export type NotificationEventType =
  | "morning_ready"
  | "nudge"
  | "evening_win"
  | "evening_ready"
  | "last_call"
  | "night_prep"
  | "sunday_review"
  | "garmin_reauth"
  | "garmin_key_expiry"
  | "system_error"
  | "test";

export const ZERO_PHI_COPY_TABLE: Record<
  NotificationEventType,
  { title: string; body: string }
> = {
  morning_ready: {
    title: "PathFit",
    body: "Your morning session is ready.",
  },
  nudge: {
    title: "PathFit",
    body: "Quick reminder — today's session is waiting.",
  },
  evening_win: {
    title: "PathFit",
    body: "Today is banked. Check your log.",
  },
  evening_ready: {
    title: "PathFit",
    body: "Evening window open — tap when ready.",
  },
  last_call: {
    title: "PathFit",
    body: "Short reset available before the day closes.",
  },
  night_prep: {
    title: "PathFit",
    body: "Tomorrow's plan is ready to preview.",
  },
  sunday_review: {
    title: "PathFit",
    body: "Your weekly review is ready.",
  },
  garmin_reauth: {
    title: "PathFit",
    body: "Garmin sync needs attention.",
  },
  garmin_key_expiry: {
    title: "PathFit",
    body: "Garmin API key expires soon — rotate in Settings.",
  },
  system_error: {
    title: "PathFit",
    body: "Scheduled check encountered an issue.",
  },
  test: {
    title: "PathFit",
    body: "PathFit notifications are active.",
  },
};

export const LEGACY_DELETED_PATHS = [
  "services/garmin",
  "scripts/garmin-auth-seed.py",
  "agent",
  "vercel.ts",
  "lib/crypto.ts",
  "tests/crypto.test.ts",
  "apps/web/src/lib/demo-store.ts",
  "apps/web/src/lib/auth-client.ts",
  "apps/web/src/proxy.ts",
  "apps/web/src/app/sign-in",
  "apps/web/src/app/api/auth",
  "apps/web/src/app/api/garmin/tokens",
] as const;
