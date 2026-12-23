import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-07: 90-Day OKR Board", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM key_results; DELETE FROM objectives;");
  });

  function insertObjectiveWithKr(opts: {
    objId: string;
    title: string;
    startDate: string;
    targetDate: string;
    krId: string;
    metricType: string;
    label: string;
    baseline: number;
    current: number;
    target: number;
    unit: string;
    source?: string;
  }) {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES (?, ?, ?, ?, 'active')`,
      )
      .run(opts.objId, opts.title, opts.startDate, opts.targetDate);
    ctx.db.sqlite
      .prepare(
        `INSERT INTO key_results (id, objective_id, metric_type, label, baseline_value, current_value, target_value, unit, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.krId,
        opts.objId,
        opts.metricType,
        opts.label,
        opts.baseline,
        opts.current,
        opts.target,
        opts.unit,
        opts.source ?? "manual",
      );
  }

  it("returns active objectives on GET /api/dashboard", async () => {
    const today = getTodayEt();
    insertObjectiveWithKr({
      objId: "obj-1",
      title: "Build 12-week aerobic base",
      startDate: addDaysIso(today, -14),
      targetDate: addDaysIso(today, 70),
      krId: "kr-1",
      metricType: "who_minutes",
      label: "Weekly WHO minutes",
      baseline: 60,
      current: 150,
      target: 150,
      unit: "mins",
    });

    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<{
      objectives: Array<{ objective: { id: string; title: string; status: string } }>;
    }>();
    expect(data.objectives.length).toBe(1);
    expect(data.objectives[0].objective.title).toBe("Build 12-week aerobic base");
    expect(data.objectives[0].objective.status).toBe("active");
  });

  it("returns leading KRs (who_minutes, streak_days) accurately", async () => {
    const today = getTodayEt();
    insertObjectiveWithKr({
      objId: "obj-lead",
      title: "Consistency Foundation",
      startDate: addDaysIso(today, -10),
      targetDate: addDaysIso(today, 74),
      krId: "kr-lead",
      metricType: "streak_days",
      label: "Active streak",
      baseline: 0,
      current: 10,
      target: 30,
      unit: "days",
    });

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{
      objectives: Array<{ keyResults: Array<{ metricType: string; currentValue: number }> }>;
    }>();
    expect(data.objectives[0].keyResults[0].metricType).toBe("streak_days");
    expect(data.objectives[0].keyResults[0].currentValue).toBe(10);
  });

  it("returns lagging KRs (strength_weight) accurately", async () => {
    const today = getTodayEt();
    insertObjectiveWithKr({
      objId: "obj-lag",
      title: "Lower Body Strength",
      startDate: addDaysIso(today, -20),
      targetDate: addDaysIso(today, 64),
      krId: "kr-lag",
      metricType: "strength_weight",
      label: "Goblet Squat",
      baseline: 35,
      current: 50,
      target: 65,
      unit: "lbs",
      source: "benchmark",
    });

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{
      objectives: Array<{
        keyResults: Array<{ metricType: string; baselineValue: number; currentValue: number; targetValue: number }>;
      }>;
    }>();
    const kr = data.objectives[0].keyResults[0];
    expect(kr.metricType).toBe("strength_weight");
    expect(kr.baselineValue).toBe(35);
    expect(kr.currentValue).toBe(50);
    expect(kr.targetValue).toBe(65);
  });

  it("computes increasing metric pacing cleanly on / and dashboard", async () => {
    const today = getTodayEt();
    insertObjectiveWithKr({
      objId: "obj-inc",
      title: "Push-up Capacity",
      startDate: addDaysIso(today, -42),
      targetDate: addDaysIso(today, 42),
      krId: "kr-inc",
      metricType: "reps",
      label: "Strict push-ups",
      baseline: 10,
      current: 25,
      target: 30,
      unit: "reps",
    });

    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toContain("Push-up Capacity");
    expect(htmlRes.text).toMatch(/ahead|on track/i);
  });

  it("computes decreasing metric pacing (weight/pace_sec) cleanly", async () => {
    const today = getTodayEt();
    insertObjectiveWithKr({
      objId: "obj-dec",
      title: "Body Composition Goal",
      startDate: addDaysIso(today, -42),
      targetDate: addDaysIso(today, 42),
      krId: "kr-dec",
      metricType: "weight",
      label: "Morning weight",
      baseline: 195,
      current: 185,
      target: 180,
      unit: "lbs",
      source: "garmin",
    });

    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toContain("Body Composition Goal");
    expect(htmlRes.text).toMatch(/ahead|on track/i);
  });
});
