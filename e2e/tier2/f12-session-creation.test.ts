import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-12: Session Creation & Freshness Boundaries", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM workout_sessions;");
    ctx.db.sqlite.exec("UPDATE videos SET last_played_at = NULL;");
  });

  it("rejects unknown mainVideoIds with 400 (W-16c)", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["nonexistent-video-id"],
    });
    expect(res.status).toBe(400);
  });

  it("rejects unknown warmupVideoId and cooldownVideoId with 400 (W-16c)", async () => {
    const badWarmup = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      warmupVideoId: "nonexistent-warmup",
      mainVideoIds: ["vid-str-1"],
    });
    expect(badWarmup.status).toBe(400);

    const badCooldown = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
      cooldownVideoId: "nonexistent-cooldown",
    });
    expect(badCooldown.status).toBe(400);
  });

  it("excludes videos played within 21 days when fresh pool exists, and falls back when exhausted", async () => {
    const recentPlayMs = Date.now() - 2 * 86_400_000;
    ctx.db.sqlite
      .prepare("UPDATE videos SET last_played_at = ? WHERE id IN ('vid-str-1', 'vid-str-2')")
      .run(recentPlayMs);

    const freshRes = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 25,
    });
    expect(freshRes.status).toBe(201);
    const freshMainIds = freshRes
      .json<{ session: { mainVideos: Array<{ id: string }> } }>()
      .session.mainVideos.map((v) => v.id);
    expect(freshMainIds).toContain("vid-str-3");

    // Mark all strength videos played recently -> fallback still creates session cleanly
    ctx.db.sqlite
      .prepare("UPDATE videos SET last_played_at = ? WHERE bucket = 'strength'")
      .run(recentPlayMs);
    const fallbackRes = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 25,
    });
    expect(fallbackRes.status).toBe(201);
    expect(
      fallbackRes.json<{ session: { mainVideos: unknown[] } }>().session.mainVideos.length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("rejects invalid scheduledDate (2026-02-29) with 400 (NEW-3)", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      scheduledDate: "2026-02-29",
    });
    expect(res.status).toBe(400);
  });

  it("rejects out-of-range targetDurationMin and difficultyTier with 400", async () => {
    const badDur = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      targetDurationMin: 200,
    });
    expect(badDur.status).toBe(400);

    const badTier = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      difficultyTier: 4,
    });
    expect(badTier.status).toBe(400);
  });
});
