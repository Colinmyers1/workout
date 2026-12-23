import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_GARMIN_API_KEY } from "../helpers/constants.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-04: Control Room / Security & Anti-Leak", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM key_results; DELETE FROM objectives;");
  });

  it("enforces explicit allowlist on appState (no isDemo, no DB internals, no garminEmail) (W-16a)", async () => {
    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<{
      isDemo?: boolean;
      appState: Record<string, unknown>;
    }>();
    expect(data.isDemo).not.toBe(true);
    expect(data.appState.isDemo).toBeUndefined();
    expect(data.appState.garminEmail).toBeUndefined();
    expect(data.appState.rawTokenDump).toBeUndefined();
    expect(data.appState.encryptedTokens).toBeUndefined();
  });

  it("blocks unauthenticated GET / with 401 and no dashboard data", async () => {
    const res = await ctx.client.get("/", { ownerEmail: null });
    expect(res.status).toBe(401);
    expect(res.text).not.toContain("Sync Garmin");
  });

  it("contains zero Telegram or Better Auth UI residue in Control Room HTML", async () => {
    const res = await ctx.client.get("/");
    expect(res.status).toBe(200);
    const lower = res.text.toLowerCase();
    expect(lower).not.toContain("telegram");
    expect(lower).not.toContain("better-auth");
    expect(lower).not.toContain("sign in with vercel");
    expect(res.text).not.toContain("demo-banner");
  });

  it("HTML-escapes objective titles to prevent XSS in Control Room SSR", async () => {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES (?, ?, '2026-01-01', '2026-04-01', 'active')`,
      )
      .run("obj-xss", `<script>window.__pwn=1</script>`);

    const res = await ctx.client.get("/");
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("<script>window.__pwn=1</script>");
    expect(res.text).toContain("&lt;script&gt;window.__pwn=1&lt;/script&gt;");
  });

  it("never leaks GARMIN_PERSONAL_API_KEY in GET / or GET /api/dashboard", async () => {
    const html = await ctx.client.get("/");
    const api = await ctx.client.get("/api/dashboard");
    expect(html.text).not.toContain(TEST_GARMIN_API_KEY);
    expect(api.text).not.toContain(TEST_GARMIN_API_KEY);
  });
});
