import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-20: Day-0 Onboarding & Custom OKR Intake", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withOllamaMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.ollamaMock!.reset();
    ctx.db.sqlite.exec(
      "DELETE FROM chat_messages; DELETE FROM key_results; DELETE FROM objectives; DELETE FROM baseline_snapshots;",
    );
    ctx.db.ensureAppState({
      ramp_mode_enabled: 1,
      baseline_hrv: null,
      athlete_profile_json: null,
    });
  });

  it("initiates Day-0 onboarding flow on onboarding chat prompt", async () => {
    ctx.ollamaMock!.state.responseText =
      "Welcome to PathFit. Share your 12-week goals, available equipment, and any movement constraints.";
    const res = await ctx.client.postJson("/api/chat", {
      message: "Run Day-0 Onboarding",
    });
    expect(res.status).toBe(200);
    const body = res.json<{ assistantMessage: { content: string } }>();
    expect(body.assistantMessage.content.length).toBeGreaterThan(10);
  });

  it("writes baseline_snapshots ONLY after explicit confirm of save_baseline proposal", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES (?, ?, 'assistant', ?, ?, 'pending', ?)`,
      )
      .run(
        "msg-base-1",
        "conv-onboard",
        "Save initial baseline snapshot?",
        JSON.stringify({
          type: "save_baseline",
          summary: "Save Day-0 baseline (185 lbs, RHR 54, 150 WHO mins)",
          before: null,
          after: { weightLbs: 185, restingHr: 54, avgWeeklyIntensityMins: 150 },
          payload: {
            capturedAt: today,
            weightLbs: 185,
            restingHr: 54,
            avgWeeklyIntensityMins: 150,
            baselineHrv: 50,
          },
        }),
        Date.now(),
      );

    expect(ctx.db.getBaselines().length).toBe(0);

    const confirm = await ctx.client.postJson("/api/chat/confirm", {
      messageId: "msg-base-1",
      decision: "confirm",
    });
    expect(confirm.status).toBe(200);
    const baselines = ctx.db.getBaselines();
    expect(baselines.length).toBe(1);
    expect(baselines[0].weight_lbs).toBe(185);
    expect(baselines[0].resting_hr).toBe(54);
  });

  it("writes objectives and key_results ONLY after explicit confirm of upsert_okr proposal", async () => {
    const today = getTodayEt();
    const target = addDaysIso(today, 84);
    ctx.db.sqlite
      .prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES (?, ?, 'assistant', ?, ?, 'pending', ?)`,
      )
      .run(
        "msg-okr-1",
        "conv-onboard",
        "Create 12-week strength objective?",
        JSON.stringify({
          type: "upsert_okr",
          summary: "Create 12-week strength and consistency OKR",
          before: null,
          after: { title: "Build 12-Week Strength Base" },
          payload: {
            title: "Build 12-Week Strength Base",
            startDate: today,
            targetDate: target,
            status: "active",
            keyResults: [
              {
                metricType: "who_minutes",
                label: "Weekly WHO minutes",
                baselineValue: 60,
                currentValue: 60,
                targetValue: 150,
                unit: "mins",
                source: "garmin",
              },
              {
                metricType: "strength_weight",
                label: "Goblet Squat",
                baselineValue: 35,
                currentValue: 35,
                targetValue: 60,
                unit: "lbs",
                source: "benchmark",
              },
            ],
          },
        }),
        Date.now(),
      );

    expect(ctx.db.getObjectives().length).toBe(0);

    const confirm = await ctx.client.postJson("/api/chat/confirm", {
      messageId: "msg-okr-1",
      decision: "confirm",
    });
    expect(confirm.status).toBe(200);
    expect(ctx.db.getObjectives().length).toBe(1);
    expect(ctx.db.getKeyResults().length).toBe(2);
  });

  it("updates athlete_profile_json on explicit confirm of update_athlete_profile proposal", async () => {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES (?, ?, 'assistant', ?, ?, 'pending', ?)`,
      )
      .run(
        "msg-prof-1",
        "conv-onboard",
        "Save equipment and injury profile?",
        JSON.stringify({
          type: "update_athlete_profile",
          summary: "Update equipment & targets",
          before: null,
          after: { targetWeeklyIntensityMins: 180 },
          payload: {
            availableEquipment: ["dumbbells", "kettlebell", "yoga_mat"],
            injuriesOrNotes: "Mild right shoulder impingement",
            targetWeeklyIntensityMins: 180,
            targetWeeklyStrengthCount: 3,
          },
        }),
        Date.now(),
      );

    const confirm = await ctx.client.postJson("/api/chat/confirm", {
      messageId: "msg-prof-1",
      decision: "confirm",
    });
    expect(confirm.status).toBe(200);
    const state = ctx.db.getAppState()!;
    expect(typeof state.athlete_profile_json).toBe("string");
    const parsed = JSON.parse(state.athlete_profile_json as string) as Record<string, unknown>;
    expect(parsed.targetWeeklyIntensityMins).toBe(180);
    expect(parsed.targetWeeklyStrengthCount).toBe(3);
  });

  it("confirms 2-week ramp opt-in in onboarding profile", async () => {
    ctx.db.ensureAppState({ ramp_mode_enabled: 0 });
    ctx.db.sqlite
      .prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES (?, ?, 'assistant', ?, ?, 'pending', ?)`,
      )
      .run(
        "msg-ramp-optin",
        "conv-onboard",
        "Enable 2-week morning ramp?",
        JSON.stringify({
          type: "update_athlete_profile",
          summary: "Enable 2-Week Wake-Up Ramp",
          before: { rampModeEnabled: false },
          after: { rampModeEnabled: true },
          payload: { rampModeEnabled: true },
        }),
        Date.now(),
      );

    const confirm = await ctx.client.postJson("/api/chat/confirm", {
      messageId: "msg-ramp-optin",
      decision: "confirm",
    });
    expect(confirm.status).toBe(200);
    expect(ctx.db.getAppState()?.ramp_mode_enabled).toBe(1);
  });
});
