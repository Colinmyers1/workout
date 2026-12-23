import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OWNER_EMAIL } from "../helpers/constants.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-13: 3-Stage Workout Player /s/[id] Security & Facade", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM objectives; DELETE FROM activity_logs; DELETE FROM workout_sessions;");
  });

  it("rejects invalid session IDs pre-DB (404 on /s/[id] and 400 on /api/sessions/[id]) (W-16i)", async () => {
    for (const badId of ["a", "bad..id", "x".repeat(81)]) {
      const pageRes = await ctx.client.get(`/s/${badId}`);
      expect(pageRes.status, `Expected 404 on /s/${badId}`).toBe(404);

      const apiRes = await ctx.client.get(`/api/sessions/${badId}`);
      expect(apiRes.status, `Expected 400 on /api/sessions/${badId}`).toBe(400);
    }

    const traversal = await ctx.client.get("/s/..%2F..%2Fetc%2Fpasswd");
    expect(traversal.status).toBe(404);
  });

  it("leaks zero HRV, sleep, weight, email, trainer notes, or OKR titles in /s/[id] HTML", async () => {
    ctx.db.ensureAppState({
      last_overnight_sleep_hours: 4.9,
      last_overnight_hrv: 32,
      baseline_hrv: 48,
      athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
    });
    ctx.db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-priv', 'Secret Rehab Goal', '2026-01-01', '2026-04-01', 'active')`,
      )
      .run();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec, trainer_note) VALUES ('log-priv', '2026-01-15', 'manual', 'mobility', 900, 'Private hip soreness note')`,
      )
      .run();

    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "mobility-recovery",
      mainVideoIds: ["vid-mob-2"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const html = await ctx.client.get(`/s/${sessionId}`);
    expect(html.status).toBe(200);
    expect(html.text).not.toContain(OWNER_EMAIL);
    expect(html.text).not.toContain("left knee pain");
    expect(html.text).not.toContain("Secret Rehab Goal");
    expect(html.text).not.toContain("Private hip soreness note");
    expect(html.text).not.toContain("lastOvernightSleepHours");
    expect(html.text).not.toContain("lastOvernightHrv");
  });

  it("renders click-to-load YouTube facade with zero eager iframe tag in initial /s/[id] HTML (W-12)", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const html = await ctx.client.get(`/s/${sessionId}`);
    expect(html.status).toBe(200);
    expect(html.text).not.toMatch(/<iframe[^>]+youtube/i);
    expect(html.text).toMatch(/Play Video/i);
  });

  it("preserves Referrer-Policy: strict-origin-when-cross-origin on /s/[id] (Error 153)", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const html = await ctx.client.get(`/s/${sessionId}`);
    expect(html.header("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("returns 404 for well-formed but nonexistent sess-<uuid> on both page and API", async () => {
    const missingId = "sess-00000000-0000-4000-8000-000000000000";
    expect((await ctx.client.get(`/s/${missingId}`)).status).toBe(404);
    expect((await ctx.client.get(`/api/sessions/${missingId}`)).status).toBe(404);
  });
});
