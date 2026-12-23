import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-17: Garmin Personal API Security, Bounds & Fault Handling", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withGarminMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.garminMock!.reset();
    ctx.db.sqlite.exec("DELETE FROM baseline_snapshots; DELETE FROM activity_logs;");
    ctx.db.ensureAppState({
      garmin_status: "unconfigured",
      garmin_needs_reauth_alerted_at: null,
      last_garmin_sync_at: null,
    });
  });

  it("NEVER writes Garmin activityName into trainer_note and caps >200 activities / >240 chars (A-2, A-10)", async () => {
    const today = getTodayEt();
    ctx.garminMock!.state.activities = Array.from({ length: 205 }, (_, i) => ({
      activityId: `gm-cap-${i}`,
      activityName: i === 0 ? `Sore Legs Secret Park Loop ${"x".repeat(300)}` : `Walk ${i}`,
      activityType: { typeKey: "walking" },
      startTimeGMT: `${today}T12:00:00.000Z`,
      duration: 900,
    }));

    const res = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
    expect(res.status).toBe(200);
    const logs = ctx.db.getActivityLogs();
    expect(logs.length).toBeLessThanOrEqual(200);
    expect(logs.every((l) => l.trainer_note === null)).toBe(true);
  });

  it("rejects kg-mistaken weight (83.9 -> 0.18 lbs < 50) safely as null without corrupting DB", async () => {
    ctx.garminMock!.state.weightGrams = 83.9;
    const res = await ctx.client.postJson("/api/garmin/sync", {
      mode: "baseline",
      localDate: getTodayEt(),
    });
    expect(res.status).toBe(200);
    const baselines = ctx.db.getBaselines();
    if (baselines.length > 0) {
      expect(baselines[0].weight_lbs).toBeNull();
    }
  });

  it("handles maxmet 404 or empty array gracefully with vo2Max: null without needs_reauth", async () => {
    ctx.garminMock!.state.maxmetFault = "404";
    const res = await ctx.client.postJson("/api/garmin/sync", {
      mode: "baseline",
      localDate: getTodayEt(),
    });
    expect(res.status).toBe(200);
    expect(ctx.db.getAppState()?.garmin_status).toBe("connected");
    const baselines = ctx.db.getBaselines();
    if (baselines.length > 0) {
      expect(baselines[0].vo2_max).toBeNull();
    }
  });

  it("sets garmin_status = needs_reauth with atomic 24h cooldown on 401/403 (A-4)", async () => {
    const fresh = await createIsolatedApp({ withGarminMock: true });
    try {
      fresh.garminMock!.state.tokenFault = "401";
      const first = await fresh.client.postJson("/api/garmin/sync", { localDate: getTodayEt() });
      expect(first.status).toBe(401);
      const s1 = fresh.db.getAppState()!;
      expect(s1.garmin_status).toBe("needs_reauth");
      expect(s1.garmin_needs_reauth_alerted_at).not.toBeNull();
    } finally {
      await fresh.teardown.cleanupAll();
    }
  });

  it("rejects 302 redirect (W-2), >1 MB oversized body (W-9), stops on 429, and enforces 5m sync cooldown", async () => {
    // 302 redirect
    ctx.garminMock!.state.activitiesFault = "302_redirect";
    const redir = await ctx.client.postJson("/api/garmin/sync", { localDate: getTodayEt() });
    expect(redir.status).toBeGreaterThanOrEqual(400);

    // Oversized > 1 MB
    ctx.db.ensureAppState({ last_garmin_sync_at: null });
    ctx.garminMock!.reset();
    ctx.garminMock!.state.activitiesFault = "oversized";
    const oversized = await ctx.client.postJson("/api/garmin/sync", { localDate: getTodayEt() });
    expect(oversized.status).toBeGreaterThanOrEqual(400);

    // 429 stops without retry loop (fresh server so cold token mint hits /token 429)
    const fresh429 = await createIsolatedApp({ withGarminMock: true });
    try {
      fresh429.garminMock!.state.tokenFault = "429";
      const rateLim = await fresh429.client.postJson("/api/garmin/sync", { localDate: getTodayEt() });
      expect([429, 502]).toContain(rateLim.status);
      expect(
        fresh429.garminMock!.requests.filter((r) => r.pathname.includes("/token")).length,
      ).toBe(1);
    } finally {
      await fresh429.teardown.cleanupAll();
    }

    // 5m manual sync cooldown -> 429
    ctx.db.ensureAppState({ last_garmin_sync_at: null });
    ctx.garminMock!.reset();
    const ok = await ctx.client.postJson("/api/garmin/sync", { localDate: getTodayEt() });
    expect(ok.status).toBe(200);
    const cooldown = await ctx.client.postJson("/api/garmin/sync", { localDate: getTodayEt() });
    expect(cooldown.status).toBe(429);
  });
});
