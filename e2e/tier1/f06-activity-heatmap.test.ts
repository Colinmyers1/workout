import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-06: 90-Day Activity Heatmap", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM activity_logs;");
  });

  it("queries and returns logs within the 90-day window on GET /api/dashboard", async () => {
    const today = getTodayEt();
    const d10 = addDaysIso(today, -10);
    ctx.db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES (?, ?, ?, ?, ?)`,
      )
      .run("log-1", d10, "manual", "strength", 1800);

    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<{ heatmapLogs: Array<{ localDate: string; durationSec: number }> }>();
    expect(data.heatmapLogs.some((l) => l.localDate === d10 && l.durationSec === 1800)).toBe(true);
  });

  it("merges multi-source logs (youtube, garmin, manual) in the heatmap dataset", async () => {
    const today = getTodayEt();
    const stmt = ctx.db.sqlite.prepare(
      `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run("log-yt", today, "youtube", "strength", 1200);
    stmt.run("log-gm", addDaysIso(today, -1), "garmin", "cardio", 1500);
    stmt.run("log-mn", addDaysIso(today, -2), "manual", "mobility", 900);

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ heatmapLogs: Array<{ source: string }> }>();
    const sources = new Set(data.heatmapLogs.map((l) => l.source));
    expect(sources.has("youtube")).toBe(true);
    expect(sources.has("garmin")).toBe(true);
    expect(sources.has("manual")).toBe(true);
  });

  it("preserves categories across logs for heatmap breakdown", async () => {
    const today = getTodayEt();
    const stmt = ctx.db.sqlite.prepare(
      `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run("log-cat-1", today, "manual", "strength", 900);
    stmt.run("log-cat-2", today, "manual", "cardio", 600);

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ heatmapLogs: Array<{ category: string; localDate: string }> }>();
    const todayCategories = data.heatmapLogs
      .filter((l) => l.localDate === today)
      .map((l) => l.category);
    expect(todayCategories).toContain("strength");
    expect(todayCategories).toContain("cardio");
  });

  it("includes multiple entries on the same date so daily totals sum accurately", async () => {
    const today = getTodayEt();
    const stmt = ctx.db.sqlite.prepare(
      `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run("log-sum-1", today, "manual", "strength", 900);
    stmt.run("log-sum-2", today, "garmin", "cardio", 1800);

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ heatmapLogs: Array<{ localDate: string; durationSec: number }> }>();
    const totalSec = data.heatmapLogs
      .filter((l) => l.localDate === today)
      .reduce((acc, l) => acc + l.durationSec, 0);
    expect(totalSec).toBe(2700);
  });

  it("renders the 90-day heatmap section in Control Room HTML", async () => {
    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text.toLowerCase()).toContain("heatmap");
  });
});
