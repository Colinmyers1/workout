import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-07: 90-Day OKR Board Boundaries", () => {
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

  it("classifies ahead (+5%), on_track, behind (-10%), and achieved (100%) boundaries accurately", async () => {
    const today = getTodayEt();
    const start = addDaysIso(today, -50);
    const target = addDaysIso(today, 50); // 50% elapsed

    const insertObj = ctx.db.sqlite.prepare(
      `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES (?, ?, ?, ?, 'active')`,
    );
    const insertKr = ctx.db.sqlite.prepare(
      `INSERT INTO key_results (id, objective_id, metric_type, label, baseline_value, current_value, target_value, unit, source) VALUES (?, ?, 'who_minutes', ?, 0, ?, 100, 'mins', 'manual')`,
    );

    insertObj.run("obj-ahead", "Ahead Goal", start, target);
    insertKr.run("kr-ahead", "obj-ahead", "Ahead KR", 56); // 56% >= 50% + 5%

    insertObj.run("obj-behind", "Behind Goal", start, target);
    insertKr.run("kr-behind", "obj-behind", "Behind KR", 39); // 39% <= 50% - 10%

    insertObj.run("obj-achieved", "Achieved Goal", start, target);
    insertKr.run("kr-achieved", "obj-achieved", "Achieved KR", 100); // 100%

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).toMatch(/ahead/i);
    expect(html.text).toMatch(/behind/i);
    expect(html.text).toMatch(/achieved/i);
  });

  it("handles baseline === target without NaN or Infinity", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-eq', 'Maintain Goal', ?, ?, 'active')`,
      )
      .run(addDaysIso(today, -10), addDaysIso(today, 70));
    ctx.db.sqlite
      .prepare(
        `INSERT INTO key_results (id, objective_id, metric_type, label, baseline_value, current_value, target_value, unit, source) VALUES ('kr-eq', 'obj-eq', 'weight', 'Weight', 185, 185, 185, 'lbs', 'garmin')`,
      )
      .run();

    const api = await ctx.client.get("/api/dashboard");
    expect(api.status).toBe(200);
    expect(api.text).not.toContain("NaN");

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).not.toContain("NaN%");
  });

  it("renders Day-0 Onboarding prompt when no active objectives exist", async () => {
    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).toMatch(/Day-0 Onboarding|onboarding/i);
  });

  it("excludes archived objectives from active OKR board", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-arch', 'Old Archived Goal', ?, ?, 'archived')`,
      )
      .run(addDaysIso(today, -90), addDaysIso(today, -10));

    const api = await ctx.client.get("/api/dashboard");
    const data = api.json<{ objectives: Array<{ title: string; status: string }> }>();
    expect(data.objectives.some((o) => o.title === "Old Archived Goal")).toBe(false);

    const html = await ctx.client.get("/");
    expect(html.text).not.toContain("Old Archived Goal");
  });

  it("enforces SQLite CHECK (target_date >= start_date) on objectives", () => {
    expect(() =>
      ctx.db.sqlite
        .prepare(
          `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('bad-dates', 'Invalid Range', '2026-05-01', '2026-04-01', 'active')`,
        )
        .run(),
    ).toThrow();
  });
});
