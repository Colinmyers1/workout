import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-12: Session Creation API & Fresh Video Selection", () => {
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

  it("creates a standard 3-stage queue (warmup, main, cooldown) via POST /api/sessions", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 25,
    });
    expect(res.status).toBe(201);
    const data = res.json<{
      session: {
        warmupVideo: { id: string } | null;
        mainVideos: Array<{ id: string }>;
        cooldownVideo: { id: string } | null;
      };
    }>();
    expect(data.session.warmupVideo).not.toBeNull();
    expect(data.session.mainVideos.length).toBeGreaterThanOrEqual(1);
    expect(data.session.cooldownVideo).not.toBeNull();
  });

  it("skips warmup and cooldown for streak_saver skill", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "streak-saver",
      bucket: "streak_saver",
      targetDurationMin: 10,
    });
    expect(res.status).toBe(201);
    const data = res.json<{
      session: {
        warmupVideo: unknown;
        mainVideos: Array<{ id: string }>;
        cooldownVideo: unknown;
      };
    }>();
    expect(data.session.warmupVideo).toBeNull();
    expect(data.session.cooldownVideo).toBeNull();
    expect(data.session.mainVideos.length).toBeGreaterThanOrEqual(1);
  });

  it("skips warmup and cooldown when targetDurationMin <= 12 (720s)", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "mobility-recovery",
      bucket: "mobility",
      targetDurationMin: 10,
    });
    expect(res.status).toBe(201);
    const data = res.json<{
      session: { warmupVideo: unknown; cooldownVideo: unknown };
    }>();
    expect(data.session.warmupVideo).toBeNull();
    expect(data.session.cooldownVideo).toBeNull();
  });

  it("accepts explicit valid video IDs in POST /api/sessions", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      warmupVideoId: "vid-warmup-1",
      mainVideoIds: ["vid-str-2"],
      cooldownVideoId: "vid-cooldown-1",
    });
    expect(res.status).toBe(201);
    const data = res.json<{
      session: {
        warmupVideo: { id: string } | null;
        mainVideos: Array<{ id: string }>;
        cooldownVideo: { id: string } | null;
      };
    }>();
    expect(data.session.warmupVideo?.id).toBe("vid-warmup-1");
    expect(data.session.mainVideos.map((v) => v.id)).toEqual(["vid-str-2"]);
    expect(data.session.cooldownVideo?.id).toBe("vid-cooldown-1");
  });

  it("returns sess-<uuid> sessionId and matching player url", async () => {
    const res = await ctx.client.postJson("/api/sessions", {
      skillUsed: "cardio-hiit",
      bucket: "cardio",
      targetDurationMin: 20,
    });
    expect(res.status).toBe(201);
    const data = res.json<{ sessionId: string; url: string }>();
    expect(data.sessionId).toMatch(/^sess-[0-9a-f-]{36}$/i);
    expect(data.url).toContain(`/s/${data.sessionId}`);
  });
});
