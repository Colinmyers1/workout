import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-11: YouTube Creator Whitelist Manager", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM youtube_channels;");
    ctx.db.seedMinimalCatalog();
  });

  it("lists seeded YouTube channels on GET /api/dashboard", async () => {
    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<{ channels: Array<{ id: string; channelId: string; enabled: boolean }> }>();
    expect(data.channels.length).toBe(6);
    expect(data.channels.every((ch) => ch.enabled === true)).toBe(true);
  });

  it("disables an existing YouTube channel via PATCH /api/state", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      toggleChannel: { id: "ch-strength", enabled: false },
    });
    expect(res.status).toBe(200);
    const data = res.json<{ channels: Array<{ id: string; enabled: boolean }> }>();
    const ch = data.channels.find((c) => c.id === "ch-strength");
    expect(ch?.enabled).toBe(false);
  });

  it("re-enables a disabled YouTube channel via PATCH /api/state", async () => {
    await ctx.client.patchJson("/api/state", {
      toggleChannel: { id: "ch-strength", enabled: false },
    });
    const res = await ctx.client.patchJson("/api/state", {
      toggleChannel: { id: "ch-strength", enabled: true },
    });
    expect(res.status).toBe(200);
    const data = res.json<{ channels: Array<{ id: string; enabled: boolean }> }>();
    expect(data.channels.find((c) => c.id === "ch-strength")?.enabled).toBe(true);
  });

  it("adds a valid UC... channel via PATCH /api/state", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      addChannel: {
        channelId: "UCValidCreator1234567890",
        channelName: "Kettlebell Daily",
        defaultBucket: "strength",
      },
    });
    expect(res.status).toBe(200);
    const data = res.json<{ channels: Array<{ channelId: string; channelName: string }> }>();
    expect(data.channels.some((c) => c.channelId === "UCValidCreator1234567890")).toBe(true);
  });

  it("reports cached video count matching SQLite videos table", async () => {
    const dbCount = ctx.db.getVideos().length;
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ cachedVideoCount?: number; videoCount?: number }>();
    const reported = data.cachedVideoCount ?? data.videoCount;
    expect(reported).toBe(dbCount);
  });
});
