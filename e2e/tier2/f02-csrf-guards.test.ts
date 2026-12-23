import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INVALID_DATES } from "../helpers/constants.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-02: CSRF / Origin / Content-Type / Size Guards", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  it("rejects Sec-Fetch-Site: cross-site with 403", async () => {
    const res = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      { secFetchSite: "cross-site" },
    );
    expect(res.status).toBe(403);
  });

  it("rejects mismatched Origin and null Origin with 403", async () => {
    const evil = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      { origin: "https://evil.example.com" },
    );
    expect(evil.status).toBe(403);

    const nullOrigin = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      { origin: "null" },
    );
    expect(nullOrigin.status).toBe(403);
  });

  it("fails closed (403) when Origin, Sec-Fetch-Site, and Referer are all absent (W-11)", async () => {
    const res = await ctx.client.patchJson(
      "/api/state",
      { rampModeEnabled: false },
      { origin: null, secFetchSite: null, referer: null },
    );
    expect(res.status).toBe(403);
  });

  it("rejects non-JSON Content-Type on mutation routes with 415", async () => {
    const res = await ctx.client.request("POST", "/api/sessions", {
      contentType: "text/plain",
      body: JSON.stringify({ skillUsed: "morning-strength" }),
    });
    expect(res.status).toBe(415);
  });

  it("rejects oversized (>32 KB) JSON payload with 413 and malformed JSON with 400", async () => {
    const oversized = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      padding: "x".repeat(40_000),
    });
    expect(oversized.status).toBe(413);

    const malformed = await ctx.client.request("PATCH", "/api/state", {
      contentType: "application/json",
      body: "{bad-json",
    });
    expect(malformed.status).toBe(400);
  });

  it("rejects non-existent calendar dates like 2026-02-29, 2026-04-31, 2026-99-99 with 400 (NEW-3)", async () => {
    for (const badDate of INVALID_DATES) {
      const res = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        scheduledDate: badDate,
      });
      expect(res.status, `Expected 400 for invalid scheduledDate ${badDate}`).toBe(400);
    }
  });
});
