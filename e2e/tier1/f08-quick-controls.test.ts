import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-08: Quick Controls Card", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.ensureAppState({
      ramp_mode_enabled: 1,
      rest_day_date: null,
      last_garmin_sync_at: null,
    });
  });

  it("toggles rampModeEnabled off and back on via PATCH /api/state", async () => {
    const offRes = await ctx.client.patchJson("/api/state", { rampModeEnabled: false });
    expect(offRes.status).toBe(200);
    expect(offRes.json<{ appState: { rampModeEnabled: boolean } }>().appState.rampModeEnabled).toBe(
      false,
    );

    const onRes = await ctx.client.patchJson("/api/state", { rampModeEnabled: true });
    expect(onRes.status).toBe(200);
    expect(onRes.json<{ appState: { rampModeEnabled: boolean } }>().appState.rampModeEnabled).toBe(
      true,
    );
  });

  it("toggles rest day on for today ET via PATCH /api/state", async () => {
    const today = getTodayEt();
    const res = await ctx.client.patchJson("/api/state", { markRestDay: true });
    expect(res.status).toBe(200);
    expect(res.json<{ appState: { restDayDate: string | null } }>().appState.restDayDate).toBe(
      today,
    );
  });

  it("clears rest day when markRestDay is false", async () => {
    await ctx.client.patchJson("/api/state", { markRestDay: true });
    const clearRes = await ctx.client.patchJson("/api/state", { markRestDay: false });
    expect(clearRes.status).toBe(200);
    expect(
      clearRes.json<{ appState: { restDayDate: string | null } }>().appState.restDayDate,
    ).toBeNull();
  });

  it("displays fresh Garmin sync indicator when lastGarminSyncAt <= 30m ago", async () => {
    const recentMs = Date.now() - 5 * 60_000;
    ctx.db.ensureAppState({ garmin_status: "connected", last_garmin_sync_at: recentMs });

    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<{ appState: { lastGarminSyncAt: string | number | null } }>();
    expect(data.appState.lastGarminSyncAt).toBeTruthy();

    const html = await ctx.client.get("/");
    expect(html.text).not.toContain("Stale >30m");
  });

  it("displays stale Garmin sync indicator when lastGarminSyncAt > 30m ago", async () => {
    const staleMs = Date.now() - 45 * 60_000;
    ctx.db.ensureAppState({ garmin_status: "connected", last_garmin_sync_at: staleMs });

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).toMatch(/Stale|30m/i);
  });
});
