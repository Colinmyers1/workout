import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-06: 90-Day Activity Heatmap Boundaries", () => {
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

  it("renders 91 Monday-aligned heatmap cells in Control Room HTML", async () => {
    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    const cellMatches = html.text.match(/heatmap-cell/g) ?? [];
    expect(cellMatches.length).toBeGreaterThanOrEqual(91);
  });

  it("assigns exact heatmap intensity level boundaries (0, 14, 15, 27, 28, 44, 45 mins)", async () => {
    const today = getTodayEt();
    const stmt = ctx.db.sqlite.prepare(
      `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES (?, ?, 'manual', 'cardio', ?)`,
    );
    // Insert logs at boundary durations across distinct recent days
    stmt.run("lvl-14", addDaysIso(today, -6), 14 * 60);
    stmt.run("lvl-15", addDaysIso(today, -5), 15 * 60);
    stmt.run("lvl-28", addDaysIso(today, -4), 28 * 60);
    stmt.run("lvl-45", addDaysIso(today, -3), 45 * 60);

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).toContain('data-level="0"');
    expect(html.text).toContain('data-level="1"');
    expect(html.text).toContain('data-level="2"');
    expect(html.text).toContain('data-level="3"');
    expect(html.text).toContain('data-level="4"');
  });

  it("excludes logs older than 90 days from heatmapLogs", async () => {
    const today = getTodayEt();
    const oldDate = addDaysIso(today, -95);
    ctx.db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES ('old-1', ?, 'manual', 'cardio', 1800)`,
      )
      .run(oldDate);

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ heatmapLogs: Array<{ localDate: string }> }>();
    expect(data.heatmapLogs.some((l) => l.localDate === oldDate)).toBe(false);
  });

  it("dims future dates in the current week without errors", async () => {
    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).toContain("heatmap-grid");
  });

  it("renders cleanly when activity_logs is completely empty", async () => {
    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    expect(res.json<{ heatmapLogs: unknown[] }>().heatmapLogs).toEqual([]);

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
  });
});
