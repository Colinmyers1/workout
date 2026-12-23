import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-10: Benchmarks & 14-Day Ledger Security & Boundaries", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withGarminMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.garminMock!.reset();
    ctx.db.sqlite.exec("DELETE FROM benchmarks; DELETE FROM activity_logs;");
    ctx.db.ensureAppState({ last_garmin_sync_at: null });
  });

  it("caps recentBenchmarks at 5 and recentLogs trainer notes cleanly", async () => {
    const today = getTodayEt();
    const bmStmt = ctx.db.sqlite.prepare(
      `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES (?, ?, 'strength', ?, 50, 10, 6, 'player')`,
    );
    for (let i = 0; i < 8; i++) {
      bmStmt.run(`bm-${i}`, addDaysIso(today, -i), `Exercise ${i}`);
    }

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ recentBenchmarks: unknown[] }>();
    expect(data.recentBenchmarks.length).toBeLessThanOrEqual(5);
  });

  it("NEVER copies Garmin activityName into trainer_note, dashboard API, or HTML (A-2)", async () => {
    const today = getTodayEt();
    ctx.garminMock!.state.activities = [
      {
        activityId: "gm-bait-1",
        activityName: "Sore Legs Secret Park Loop",
        activityType: { typeKey: "walking" },
        startTimeGMT: `${today}T14:00:00.000Z`,
        duration: 1800,
      },
    ];
    const sync = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
    expect(sync.status).toBe(200);

    const logs = ctx.db.getActivityLogs();
    expect(logs[0].trainer_note).toBeNull();

    const api = await ctx.client.get("/api/dashboard");
    expect(api.text).not.toContain("Secret Park Loop");

    const html = await ctx.client.get("/");
    expect(html.text).not.toContain("Secret Park Loop");
  });

  it("excludes trainer notes older than 14 days from recentLogs", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec, trainer_note) VALUES ('old-note', ?, 'manual', 'mobility', 900, 'Stale 20 day old note')`,
      )
      .run(addDaysIso(today, -20));

    const api = await ctx.client.get("/api/dashboard");
    const data = api.json<{ recentLogs: Array<{ trainerNote: string | null }> }>();
    expect(data.recentLogs.some((l) => l.trainerNote === "Stale 20 day old note")).toBe(false);
  });

  it("enforces SQLite CHECK bounds on benchmarks (metric_value > 0, reps <= 500, rpe 1..10)", () => {
    const today = getTodayEt();
    expect(() =>
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bad-val', ?, 'strength', 'Squat', 0, 5, 6, 'player')`,
        )
        .run(today),
    ).toThrow();
    expect(() =>
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bad-reps', ?, 'strength', 'Squat', 100, 501, 6, 'player')`,
        )
        .run(today),
    ).toThrow();
    expect(() =>
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bad-rpe', ?, 'strength', 'Squat', 100, 5, 11, 'player')`,
        )
        .run(today),
    ).toThrow();
  });

  it("HTML-escapes trainerNote payloads containing XSS vectors on /", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec, trainer_note) VALUES ('xss-note', ?, 'manual', 'mobility', 900, ?)`,
      )
      .run(today, `<img src=x onerror=alert(1)>`);

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).not.toContain("<img src=x onerror=alert(1)>");
    expect(html.text).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
