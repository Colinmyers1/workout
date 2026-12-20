"use client";

import { useMemo, useState } from "react";
import { formatShortDate } from "@/lib/format";
import type { SerializedActivityLog } from "@/lib/types";

interface ActivityHeatmapProps {
  todayEt: string;
  logs: SerializedActivityLog[];
}

interface DayCell {
  isoDate: string;
  totalMinutes: number;
  categories: string[];
  sources: string[];
  level: 0 | 1 | 2 | 3 | 4;
  isToday: boolean;
  isFuture: boolean;
}

function addDaysUtc(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map((v) => Number.parseInt(v, 10));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function getWeekdayMonIndex(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map((v) => Number.parseInt(v, 10));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  return (dt.getUTCDay() + 6) % 7; // 0 = Mon .. 6 = Sun
}

function computeLevel(minutes: number): 0 | 1 | 2 | 3 | 4 {
  if (minutes <= 0) return 0;
  if (minutes < 15) return 1;
  if (minutes < 28) return 2;
  if (minutes < 45) return 3;
  return 4;
}

export function ActivityHeatmap({ todayEt, logs }: ActivityHeatmapProps) {
  const [selected, setSelected] = useState<DayCell | null>(null);

  const { cells, activeDays, totalMins90 } = useMemo(() => {
    const byDate = new Map<
      string,
      { totalSec: number; categories: Set<string>; sources: Set<string> }
    >();

    for (const log of logs) {
      const entry = byDate.get(log.localDate) ?? {
        totalSec: 0,
        categories: new Set<string>(),
        sources: new Set<string>(),
      };
      entry.totalSec += log.durationSec;
      entry.categories.add(log.category);
      entry.sources.add(log.source);
      byDate.set(log.localDate, entry);
    }

    // 13 full Monday-aligned weeks ending on today's week
    const todayDow = getWeekdayMonIndex(todayEt);
    const startIso = addDaysUtc(todayEt, -(12 * 7 + todayDow));
    const totalSlots = 13 * 7;

    const list: DayCell[] = [];
    let daysActive = 0;
    let minsSum = 0;

    for (let i = 0; i < totalSlots; i += 1) {
      const isoDate = addDaysUtc(startIso, i);
      const isFuture = isoDate > todayEt;
      const entry = byDate.get(isoDate);
      const totalMinutes = entry ? Math.round(entry.totalSec / 60) : 0;
      if (!isFuture && totalMinutes > 0) {
        daysActive += 1;
        minsSum += totalMinutes;
      }

      list.push({
        isoDate,
        totalMinutes,
        categories: entry ? Array.from(entry.categories) : [],
        sources: entry ? Array.from(entry.sources) : [],
        level: isFuture ? 0 : computeLevel(totalMinutes),
        isToday: isoDate === todayEt,
        isFuture,
      });
    }

    return { cells: list, activeDays: daysActive, totalMins90: minsSum };
  }, [logs, todayEt]);

  return (
    <section className="card card-padded" aria-labelledby="heatmap-heading">
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <span className="section-eyebrow">90-Day Consistency Ledger</span>
          <h2 id="heatmap-heading" className="card-title">
            Quiet Accumulation
          </h2>
        </div>
        <span className="mono" style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
          {activeDays} active days · {totalMins90} mins
        </span>
      </div>

      <div className="heatmap-wrap">
        <div
          className="heatmap-grid"
          role="grid"
          aria-label="90-day workout consistency calendar"
          onMouseLeave={() => setSelected(null)}
        >
          {cells.map((cell) => {
            const label = cell.isFuture
              ? `${formatShortDate(cell.isoDate)} (upcoming)`
              : cell.totalMinutes > 0
                ? `${formatShortDate(cell.isoDate)}: ${cell.totalMinutes} min (${cell.categories.join(", ")})`
                : `${formatShortDate(cell.isoDate)}: rest / no log`;

            return (
              <button
                key={cell.isoDate}
                type="button"
                className="heatmap-cell"
                data-level={cell.level}
                data-today={cell.isToday ? "true" : "false"}
                title={label}
                aria-label={label}
                style={cell.isFuture ? { opacity: 0.35 } : undefined}
                onMouseEnter={() => setSelected(cell)}
                onFocus={() => setSelected(cell)}
              />
            );
          })}
        </div>
      </div>

      <div className="heatmap-footer">
        <span className="mono" style={{ fontSize: 11 }}>
          {selected
            ? selected.isFuture
              ? `${formatShortDate(selected.isoDate)} — upcoming`
              : selected.totalMinutes > 0
                ? `${formatShortDate(selected.isoDate)} — ${selected.totalMinutes} min · ${selected.categories.join(", ")} (${selected.sources.join(", ")})`
                : `${formatShortDate(selected.isoDate)} — no logged activity`
            : "Hover or focus a square to inspect daily volume."}
        </span>

        <div className="heatmap-legend" aria-hidden="true">
          <span>Less</span>
          <span
            className="heatmap-swatch"
            style={{ background: "var(--bg-recessed)" }}
          />
          <span
            className="heatmap-swatch"
            style={{ background: "var(--sage-1)" }}
          />
          <span
            className="heatmap-swatch"
            style={{ background: "var(--sage-2)" }}
          />
          <span
            className="heatmap-swatch"
            style={{ background: "var(--sage-3)" }}
          />
          <span
            className="heatmap-swatch"
            style={{ background: "var(--sage-4)" }}
          />
          <span>More</span>
        </div>
      </div>
    </section>
  );
}
