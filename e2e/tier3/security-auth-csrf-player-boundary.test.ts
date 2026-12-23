import { describe, expect, it } from "vitest";
import { INTRUDER_EMAIL, OWNER_EMAIL, PHI_CANARY_STRINGS } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 3 — Auth, CSRF, Invalid Session Boundary & Zero-PHI Player Pairwise Security", () => {
  it("Pair 18: Tailscale auth failure blocks both POST /api/chat/confirm and POST /api/push/subscribe with zero DB mutation", async () => {
    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      ctx.db.sqlite
        .prepare(
          `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES ('msg-auth-gate', 'conv-sec', 'assistant', 'Update HRV?', ?, 'pending', ?)`,
        )
        .run(
          JSON.stringify({
            type: "update_athlete_profile",
            summary: "Update baselineHrv",
            before: null,
            after: { baselineHrv: 55 },
            payload: { baselineHrv: 55 },
          }),
          Date.now(),
        );

      const unauthConfirm = await ctx.client.postJson(
        "/api/chat/confirm",
        { messageId: "msg-auth-gate", decision: "confirm" },
        { ownerEmail: null },
      );
      expect(unauthConfirm.status).toBe(401);

      const intruderConfirm = await ctx.client.postJson(
        "/api/chat/confirm",
        { messageId: "msg-auth-gate", decision: "confirm" },
        { ownerEmail: INTRUDER_EMAIL },
      );
      expect(intruderConfirm.status).toBe(403);
      expect(ctx.db.getAppState()?.baseline_hrv).toBeNull();

      const device = ctx.webPushMock!.createDeviceSubscription("/push/unauth");
      const unauthSub = await ctx.client.postJson(
        "/api/push/subscribe",
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        { ownerEmail: null },
      );
      expect(unauthSub.status).toBe(401);

      const intruderSub = await ctx.client.postJson(
        "/api/push/subscribe",
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        { ownerEmail: INTRUDER_EMAIL },
      );
      expect(intruderSub.status).toBe(403);
      expect(ctx.db.getPushSubscriptions().length).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 19: Cross-site CSRF & missing origin headers fail closed (403) on /api/state and /api/garmin/sync", async () => {
    const ctx = await createIsolatedApp({ withGarminMock: true });
    try {
      const stateCsrf = await ctx.client.patchJson(
        "/api/state",
        { rampModeEnabled: false },
        { secFetchSite: "cross-site", origin: "https://attacker.example.com" },
      );
      expect(stateCsrf.status).toBe(403);
      expect(ctx.db.getAppState()?.ramp_mode_enabled).toBe(1);

      const garminNoOrigin = await ctx.client.postJson(
        "/api/garmin/sync",
        {},
        { origin: null, secFetchSite: null, referer: null },
      );
      expect(garminNoOrigin.status).toBe(403);
      expect(ctx.garminMock!.requests.length).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 20: Invalid sessionId on /s/[id] and /api/sessions/[id] fails pre-DB with zero PHI or stack trace leak", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        last_overnight_sleep_hours: 4.9,
        last_overnight_hrv: 32,
        athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
      },
    });
    try {
      const badPage = await ctx.client.get("/s/invalid..session..id");
      expect(badPage.status).toBe(404);
      expect(badPage.text).not.toContain("node_modules");
      expect(badPage.text).not.toContain(OWNER_EMAIL);
      for (const canary of ["left knee pain", "4.9", "Secret Park Loop"]) {
        expect(badPage.text).not.toContain(canary);
      }

      const badApi = await ctx.client.get("/api/sessions/invalid..session..id");
      expect(badApi.status).toBe(400);
      expect(badApi.text).not.toContain("left knee pain");
      void PHI_CANARY_STRINGS;
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 21: POST /api/sessions + GET /s/[id] renders zero-PHI RSC with youtube-nocookie facade & Referrer-Policy", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        last_overnight_sleep_hours: 4.9,
        last_overnight_hrv: 32,
        baseline_hrv: 50,
        athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
      },
    });
    try {
      ctx.db.sqlite
        .prepare(
          `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-sec', 'Private Rehab Objective', '2026-01-01', '2026-04-01', 'active')`,
        )
        .run();

      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        warmupVideoId: "vid-warmup-1",
        mainVideoIds: ["vid-str-1"],
        cooldownVideoId: "vid-cooldown-1",
      });
      expect(created.status).toBe(201);
      const { sessionId } = created.json<{ sessionId: string }>();

      const player = await ctx.client.get(`/s/${sessionId}`);
      expect(player.status).toBe(200);
      expect(player.header("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(player.header("x-robots-tag")).toContain("noindex");
      expect(player.text).not.toMatch(/<iframe[^>]+youtube/i);
      expect(player.text).toMatch(/Play Video/i);

      // Zero PHI in RSC payload/HTML
      expect(player.text).not.toContain(OWNER_EMAIL);
      expect(player.text).not.toContain("left knee pain");
      expect(player.text).not.toContain("Private Rehab Objective");
      expect(player.text).not.toContain("lastOvernightHrv");
      expect(player.text).not.toContain("lastOvernightSleepHours");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
