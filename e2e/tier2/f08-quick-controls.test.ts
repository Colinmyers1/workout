import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { INVALID_DATES } from "../helpers/constants.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-08: Quick Controls Boundaries & Auth", () => {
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

  it("rejects invalid restDayDate calendar strings with 400", async () => {
    for (const badDate of INVALID_DATES.slice(0, 3)) {
      const res = await ctx.client.patchJson("/api/state", { markRestDay: badDate });
      expect(res.status).toBe(400);
    }
  });

  it("handles missing lastGarminSyncAt cleanly in API and Control Room HTML", async () => {
    const api = await ctx.client.get("/api/dashboard");
    expect(api.status).toBe(200);
    expect(api.json<{ appState: { lastGarminSyncAt: null } }>().appState.lastGarminSyncAt).toBeNull();

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
  });

  it("keeps double/concurrent ramp and rest toggles idempotent", async () => {
    const [r1, r2] = await Promise.all([
      ctx.client.patchJson("/api/state", { rampModeEnabled: false }),
      ctx.client.patchJson("/api/state", { rampModeEnabled: false }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(ctx.db.getAppState()?.ramp_mode_enabled).toBe(0);
  });

  it("persists ramp_mode_enabled strictly as SQLite integer 0/1 with CHECK constraint", () => {
    expect(() =>
      ctx.db.sqlite.prepare("UPDATE app_state SET ramp_mode_enabled = 2 WHERE id = 1").run(),
    ).toThrow();
  });

  it("blocks unauthenticated PATCH /api/state mutations with 401", async () => {
    const res = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      { ownerEmail: null },
    );
    expect(res.status).toBe(401);
    expect(ctx.db.getAppState()?.ramp_mode_enabled).toBe(1);
  });
});
