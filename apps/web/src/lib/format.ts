export function formatDurationClock(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatMinutesLabel(totalSec: number): string {
  const mins = Math.max(1, Math.round(totalSec / 60));
  return `${mins} min`;
}

export function formatEasternDisplayDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map((v) => Number.parseInt(v, 10));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(dt);
}

export function formatShortDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map((v) => Number.parseInt(v, 10));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(dt);
}

export function formatRelativeSyncTime(isoTimestamp: string | null): string {
  if (!isoTimestamp) return "Never synced";
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return "Sync unknown";
  const diffMin = Math.round((Date.now() - ms) / 60_000);
  if (diffMin < 1) return "Synced just now";
  if (diffMin < 60) return `Synced ${diffMin}m ago`;
  const diffHrs = Math.round(diffMin / 60);
  if (diffHrs < 24) return `Synced ${diffHrs}h ago`;
  const diffDays = Math.round(diffHrs / 24);
  return `Synced ${diffDays}d ago`;
}

export function formatSkillLabel(skill: string): string {
  const map: Record<string, string> = {
    "morning-strength": "Morning Strength",
    "morning-cardio": "Morning Cardio",
    "mobility-recovery": "Mobility & Recovery",
    "core-stability": "Core Stability",
    "streak-saver": "10-Min Streak Saver",
  };
  return (
    map[skill] ??
    skill
      .split(/[-_]/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

export function formatBucketLabel(bucket: string): string {
  const map: Record<string, string> = {
    strength: "Strength",
    cardio: "Cardio",
    mobility: "Mobility",
    core: "Core",
    streak_saver: "Streak Saver",
    warmup: "Warm-Up",
    cooldown: "Cool-Down",
  };
  return map[bucket] ?? bucket;
}

export function skillToBucket(skill: string): string {
  const lower = skill.toLowerCase();
  if (lower.includes("streak")) return "streak_saver";
  if (lower.includes("strength")) return "strength";
  if (lower.includes("cardio")) return "cardio";
  if (lower.includes("mobility") || lower.includes("recovery")) return "mobility";
  if (lower.includes("core")) return "core";
  return "strength";
}

export function skillToCategory(
  skill: string
): "strength" | "cardio" | "mobility" | "other" {
  const lower = skill.toLowerCase();
  if (lower.includes("strength")) return "strength";
  if (lower.includes("cardio")) return "cardio";
  if (lower.includes("mobility") || lower.includes("recovery")) return "mobility";
  return "other";
}

export function formatPacingStatus(status: string): string {
  switch (status) {
    case "ahead":
      return "Ahead";
    case "on_track":
      return "On Track";
    case "behind":
      return "Behind";
    case "achieved":
      return "Achieved";
    default:
      return status;
  }
}

export function formatMetricValue(value: number, unit: string): string {
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(1);
  if (unit === "pace_sec" || unit === "sec") {
    return formatDurationClock(value);
  }
  return `${rounded}${unit ? ` ${unit}` : ""}`;
}

export const STOIC_EPIGRAPHS: ReadonlyArray<{ quote: string; author: string }> = [
  {
    quote: "First say to yourself what you would be; and then do what you have to do.",
    author: "Epictetus",
  },
  {
    quote: "Well-being is realized by small steps, but is truly no small thing.",
    author: "Zeno of Citium",
  },
  {
    quote: "We suffer more often in imagination than in reality. Step onto the mat.",
    author: "Seneca",
  },
  {
    quote: "The impediment to action advances action. What stands in the way becomes the way.",
    author: "Marcus Aurelius",
  },
  {
    quote: "Waste no more time arguing about what a good morning routine should be. Begin.",
    author: "Marcus Aurelius",
  },
  {
    quote: "Discipline is freedom kept in small, unhurried deposits each dawn.",
    author: "Stoic Axiom",
  },
];

export function pickEpigraphForDate(isoDate: string): {
  quote: string;
  author: string;
} {
  let hash = 0;
  for (let i = 0; i < isoDate.length; i += 1) {
    hash = (hash * 31 + isoDate.charCodeAt(i)) >>> 0;
  }
  return STOIC_EPIGRAPHS[hash % STOIC_EPIGRAPHS.length];
}
