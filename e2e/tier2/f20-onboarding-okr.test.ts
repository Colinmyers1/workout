import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-20: Day-0 Onboarding & Custom OKR Confirmation Boundaries", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec(
      "DELETE FROM chat_messages; DELETE FROM key_results; DELETE FROM objectives; DELETE FROM baseline_snapshots;",
    );
  });

  it("leaves objectives and key_results untouched when OKR proposal is rejected", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES ('msg-okr-rej', 'conv-1', 'assistant', 'Create OKR?', ?, 'pending', ?)`,
      )
      .run(
        JSON.stringify({
          type: "upsert_okr",
          summary: "Create OKR",
          payload: {
            title: "Should Not Be Created",
            startDate: today,
            targetDate: "2026-12-31",
            status: "active",
            keyResults: [
              {
                metricType: "who_minutes",
                label: "WHO mins",
                baselineValue: 0,
                currentValue: 0,
                targetValue: 150,
                unit: "mins",
                source: "garmin",
              },
            ],
          },
        }),
        Date.now(),
      );

    const res = await ctx.client.postJson("/api/chat/confirm", {
      messageId: "msg-okr-rej",
      decision: "reject",
    });
    expect(res.status).toBe(200);
    expect(ctx.db.getObjectives().length).toBe(0);
    expect(ctx.db.getKeyResults().length).toBe(0);
  });

  it("does NOT overwrite existing active OKRs from an unconfirmed proposal", async () => {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-existing', 'Existing Objective', '2026-01-01', '2026-04-01', 'active')`,
      )
      .run();

    await ctx.client.postJson("/api/chat", {
      message: "Run Day-0 Onboarding and overwrite my goals",
    });

    const objs = ctx.db.getObjectives();
    expect(objs.length).toBe(1);
    expect(objs[0].title).toBe("Existing Objective");
  });

  it("rejects benchmarksJson > 16 KB on save_baseline confirmation with 400 (W-9)", async () => {
    // 1. SQLite CHECK constraint enforces an even tighter 8192-byte cap on proposed_action_json
    const oversizedAction = JSON.stringify({
      type: "save_baseline",
      summary: "Oversized baseline",
      payload: {
        capturedAt: getTodayEt(),
        benchmarksJson: { note: "x".repeat(17_000) },
      },
    });
    expect(() =>
      ctx.db.sqlite
        .prepare(
          `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES ('msg-big-bm', 'conv-1', 'assistant', 'Save baseline?', ?, 'pending', ?)`,
        )
        .run(oversizedAction, Date.now()),
    ).toThrow(/CHECK/);
    expect(ctx.db.getBaselines().length).toBe(0);

    // 2. Application Zod schema also rejects benchmarksJson > 16 KB independent of SQLite CHECK
    const { execFileSync } = await import("node:child_process");
    const { REPO_ROOT } = await import("../helpers/constants.js");
    const script = [
      'import { saveBaselinePayloadSchema } from "./lib/coach-tools.ts";',
      'const res = saveBaselinePayloadSchema.safeParse({ capturedAt: "2026-01-15", benchmarksJson: { note: "x".repeat(17_000) } });',
      "console.log(JSON.stringify({ success: res.success }));",
    ].join("\n");
    const out = execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(JSON.parse(out.trim())).toEqual({ success: false });
  });

  it("rejects OKR proposal with targetDate < startDate with 400", async () => {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES ('msg-bad-dates', 'conv-1', 'assistant', 'Create OKR?', ?, 'pending', ?)`,
      )
      .run(
        JSON.stringify({
          type: "upsert_okr",
          summary: "Bad date range OKR",
          payload: {
            title: "Backwards Dates",
            startDate: "2026-05-01",
            targetDate: "2026-04-01",
            status: "active",
            keyResults: [],
          },
        }),
        Date.now(),
      );

    const res = await ctx.client.postJson("/api/chat/confirm", {
      messageId: "msg-bad-dates",
      decision: "confirm",
    });
    expect(res.status).toBe(400);
    expect(ctx.db.getObjectives().length).toBe(0);
  });

  it("rejects targetWeeklyIntensityMins < 30 or > 1000 on profile confirmation with 400", async () => {
    const stmt = ctx.db.sqlite.prepare(
      `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES (?, 'conv-1', 'assistant', 'Update?', ?, 'pending', ?)`,
    );
    stmt.run(
      "msg-who-low",
      JSON.stringify({
        type: "update_athlete_profile",
        summary: "WHO target 29",
        payload: { targetWeeklyIntensityMins: 29 },
      }),
      Date.now(),
    );
    stmt.run(
      "msg-who-high",
      JSON.stringify({
        type: "update_athlete_profile",
        summary: "WHO target 1001",
        payload: { targetWeeklyIntensityMins: 1001 },
      }),
      Date.now() + 1,
    );

    expect(
      (
        await ctx.client.postJson("/api/chat/confirm", {
          messageId: "msg-who-low",
          decision: "confirm",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await ctx.client.postJson("/api/chat/confirm", {
          messageId: "msg-who-high",
          decision: "confirm",
        })
      ).status,
    ).toBe(400);
  });
});
