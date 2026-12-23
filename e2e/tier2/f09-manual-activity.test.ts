import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-09: Manual Activity Logging Boundaries", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM activity_logs;");
    ctx.db.ensureAppState({
      current_streak: 0,
      longest_streak: 0,
      last_active_date: null,
      weekly_intensity_mins: 0,
      weekly_strength_count: 0,
    });
  });

  it("rejects durationMin 0, -1, and 481 with 400", async () => {
    for (const badMin of [0, -1, 481]) {
      const res = await ctx.client.patchJson("/api/state", {
        logManualActivity: { category: "strength", durationMin: badMin },
      });
      expect(res.status, `Expected 400 for durationMin=${badMin}`).toBe(400);
    }
  });

  it("rejects rpe 0 and 11 with 400", async () => {
    for (const badRpe of [0, 11]) {
      const res = await ctx.client.patchJson("/api/state", {
        logManualActivity: { category: "strength", durationMin: 20, rpe: badRpe },
      });
      expect(res.status, `Expected 400 for rpe=${badRpe}`).toBe(400);
    }
  });

  it("rejects trainerNote longer than 1000 chars with 400", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "mobility",
        durationMin: 20,
        trainerNote: "a".repeat(1001),
      },
    });
    expect(res.status).toBe(400);
  });

  it("enforces 15-min streak threshold: 14 min does NOT increment streak vs 15 min does", async () => {
    const today = getTodayEt();
    const res14 = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "mobility",
        durationMin: 14,
        localDate: today,
      },
    });
    expect(res14.status).toBe(200);
    expect(ctx.db.getAppState()?.current_streak).toBe(0);

    const res15 = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "mobility",
        durationMin: 1, // 14 + 1 = 15 mins total today
        localDate: today,
      },
    });
    expect(res15.status).toBe(200);
    expect(ctx.db.getAppState()?.current_streak).toBe(1);
  });

  it("rejects invalid calendar localDate (2026-02-29, 2026-99-99) with 400", async () => {
    for (const badDate of ["2026-02-29", "2026-99-99"]) {
      const res = await ctx.client.patchJson("/api/state", {
        logManualActivity: {
          category: "cardio",
          durationMin: 20,
          localDate: badDate,
        },
      });
      expect(res.status).toBe(400);
    }
  });
});
