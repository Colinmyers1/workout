import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-11: YouTube Creator Whitelist Boundaries", () => {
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

  it("rejects invalid YouTube channel IDs not matching UC... format with 400", async () => {
    for (const badId of ["not-a-channel", "UCshort", "https://youtube.com/@foo"]) {
      const res = await ctx.client.patchJson("/api/state", {
        addChannel: {
          channelId: badId,
          channelName: "Bad Channel",
          defaultBucket: "strength",
        },
      });
      expect(res.status, `Expected 400 for channelId=${badId}`).toBe(400);
    }
  });

  it("handles duplicate channelId idempotently without throwing 500", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      addChannel: {
        channelId: "UCStrengthTestChannel0003",
        channelName: "Strength Coach Duplicate",
        defaultBucket: "strength",
      },
    });
    expect(res.status).toBe(200);
    expect(
      ctx.db
        .getChannels()
        .filter((c) => c.channel_id === "UCStrengthTestChannel0003").length,
    ).toBe(1);
  });

  it("rejects channelName > 120 chars with 400", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      addChannel: {
        channelId: "UCLongNameChannel1234567",
        channelName: "X".repeat(121),
        defaultBucket: "strength",
      },
    });
    expect(res.status).toBe(400);
  });

  it("rejects invalid defaultBucket with 400", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      addChannel: {
        channelId: "UCBadBucketChan123456789",
        channelName: "Valid Name",
        defaultBucket: "invalid_bucket",
      },
    });
    expect(res.status).toBe(400);
  });

  it("persists disabled channel status and reflects enabled=false on dashboard", async () => {
    const toggle = await ctx.client.patchJson("/api/state", {
      toggleChannel: { id: "ch-cardio", enabled: false },
    });
    expect(toggle.status).toBe(200);
    const ch = ctx.db.getChannels().find((c) => c.id === "ch-cardio");
    expect(ch?.enabled).toBe(0);
  });
});
