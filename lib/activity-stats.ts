import { and, eq, gte, lte } from "drizzle-orm";
import type { PathFitDb } from "../db";
import { activityLogs } from "../db/schema";
import { addDaysToIsoDate, getEasternWeekStart } from "./coaching-rules";

/**
 * Counts strength activity logs in the Eastern Time week containing `referenceDate`.
 * Synchronous so it can be called inside better-sqlite3 `db.transaction(...)` blocks
 * as well as async callers via `await`.
 */
export function recalculateWeeklyStrengthCount(
  db: PathFitDb,
  referenceDate: Date = new Date()
): number {
  const weekStart = getEasternWeekStart(referenceDate);
  const weekEnd = addDaysToIsoDate(weekStart, 6);

  const rows = db
    .select({ id: activityLogs.id })
    .from(activityLogs)
    .where(
      and(
        gte(activityLogs.localDate, weekStart),
        lte(activityLogs.localDate, weekEnd),
        eq(activityLogs.category, "strength")
      )
    )
    .all();

  return rows.length;
}

/**
 * Totals logged active minutes for a given Eastern Time calendar date.
 * Synchronous for compatibility with better-sqlite3 transactions.
 */
export function getActiveMinutesForDate(
  db: PathFitDb,
  localDate: string
): number {
  const rows = db
    .select({ durationSec: activityLogs.durationSec })
    .from(activityLogs)
    .where(eq(activityLogs.localDate, localDate))
    .all();

  const totalSec = rows.reduce((sum, row) => sum + row.durationSec, 0);
  return Math.round(totalSec / 60);
}
