import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../helpers/constants.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-13: 3-Stage Workout Player /s/[id]", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM workout_sessions;");
  });

  it("renders GET /s/[id] with HTTP 200 and stage navigation landmarks", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 25,
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.get(`/s/${sessionId}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain("Warm-Up");
    expect(res.text).toContain("Cool-Down");
  });

  it("returns hydrated stage videos from GET /api/sessions/[id]", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      warmupVideoId: "vid-warmup-1",
      mainVideoIds: ["vid-str-1"],
      cooldownVideoId: "vid-cooldown-1",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.get(`/api/sessions/${sessionId}`);
    expect(res.status).toBe(200);
    const data = res.json<{
      session: {
        id: string;
        warmupVideo: { youtubeId: string } | null;
        mainVideos: Array<{ youtubeId: string }>;
        cooldownVideo: { youtubeId: string } | null;
      };
    }>();
    expect(data.session.id).toBe(sessionId);
    expect(data.session.warmupVideo?.youtubeId).toBe("wrmUpVid001");
    expect(data.session.mainVideos[0]?.youtubeId).toBe("strngVid001");
    expect(data.session.cooldownVideo?.youtubeId).toBe("cldwnVid001");
  });

  it("configures youtube-nocookie.com as the embed host in WorkoutPlayer.tsx", () => {
    const playerPath = path.join(
      REPO_ROOT,
      "apps",
      "web",
      "src",
      "components",
      "WorkoutPlayer.tsx",
    );
    const src = fs.readFileSync(playerPath, "utf8");
    expect(src).toContain("https://www.youtube-nocookie.com");
  });

  it("renders gracefully when a session has empty stage video references", async () => {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO workout_sessions (id, scheduled_date, slot, skill_used, warmup_video_id, main_video_ids_json, cooldown_video_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "sess-11111111-1111-4111-8111-111111111111",
        "2026-01-15",
        "manual",
        "mobility-recovery",
        null,
        "[]",
        null,
        "pending",
      );

    const res = await ctx.client.get("/s/sess-11111111-1111-4111-8111-111111111111");
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/Complete|Debrief/i);
  });

  it("includes rel=noopener noreferrer on external YouTube links", () => {
    const playerPath = path.join(
      REPO_ROOT,
      "apps",
      "web",
      "src",
      "components",
      "WorkoutPlayer.tsx",
    );
    const src = fs.readFileSync(playerPath, "utf8");
    expect(src).toContain("noopener noreferrer");
  });
});
