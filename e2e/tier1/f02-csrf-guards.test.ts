import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-02: CSRF / Origin / Content-Type / Size Guards", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withGarminMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM workout_sessions; DELETE FROM activity_logs;");
    ctx.db.ensureAppState({ last_garmin_sync_at: null, ramp_mode_enabled: 1 });
  });

  it("allows mutation when Origin matches APP_BASE_URL", async () => {
    const res = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      { origin: ctx.server.baseUrl, secFetchSite: null },
    );
    expect(res.status).toBe(200);
  });

  it("allows mutation with Sec-Fetch-Site: same-origin and matching Origin", async () => {
    const res = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: true },
      { origin: ctx.server.baseUrl, secFetchSite: "same-origin" },
    );
    expect(res.status).toBe(200);
  });

  it("allows mutation via valid Referer fallback when Origin and Sec-Fetch-Site are absent", async () => {
    const res = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      {
        origin: null,
        secFetchSite: null,
        referer: `${ctx.server.baseUrl}/`,
      },
    );
    expect(res.status).toBe(200);
  });

  it("accepts valid JSON mutation on POST /api/sessions with explicit Content-Type: application/json", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 20,
    });
    expect(res.status).toBe(201);
  });

  it("allows empty-body POST /api/garmin/sync without Content-Type: application/json", async () => {
    const res = await ctx.client.request("POST", "/api/garmin/sync", {
      contentType: null,
    });
    expect(res.status).toBe(200);
    const body = res.json<{ status: string }>();
    expect(body.status).toBeTruthy();
  });
});
