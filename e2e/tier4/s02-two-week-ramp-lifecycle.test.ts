import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { addDaysIso } from "../helpers/date.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 2: 2-Week Ramp Week Full Lifecycle", () => {
  it("caps 7 consecutive morning sessions at <=10m and unlocks normal 20-35m sessions on Day 8", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        ramp_mode_enabled: 1,
        ramp_completed_mornings: 0,
        last_overnight_sleep_hours: 7.8,
        last_overnight_hrv: 55,
        baseline_hrv: 50,
      },
    });
    try {
      const startDate = "2026-01-12";
      for (let i = 0; i < 7; i += 1) {
        const day = addDaysIso(startDate, i);
        const nowIso = `${day}T11:45:00Z`; // 06:45 EST
        ctx.db.ensureAppState({ last_garmin_sync_at: Date.parse(nowIso) });

        const tick = await runPathfitTick(
          ["--slot", "morning_dispatch", "--now", nowIso],
          { PATHFIT_DB_PATH: ctx.dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
        );
        expect(tick.exitCode).toBe(0);

        const session = ctx.db.getSessions().find((s) => s.scheduled_date === day);
        expect(session).toBeDefined();
        expect(["streak-saver", "mobility-recovery"]).toContain(session!.skill_used);
        expect(session!.warmup_video_id).toBeNull();
        expect(session!.cooldown_video_id).toBeNull();

        const debrief = await ctx.client.postJson(`/api/sessions/${session!.id}/debrief`, {
          rpe: 5,
        });
        expect(debrief.status).toBe(200);
      }

      const postRampState = ctx.db.getAppState()!;
      expect(postRampState.ramp_completed_mornings).toBe(7);
      expect(postRampState.current_streak).toBe(7);
      expect(postRampState.streak_freezes).toBe(1);

      // Day 8 unlocks normal full-length morning session
      const day8 = addDaysIso(startDate, 7);
      const day8Now = `${day8}T11:45:00Z`;
      ctx.db.ensureAppState({ last_garmin_sync_at: Date.parse(day8Now) });

      const day8Tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", day8Now],
        { PATHFIT_DB_PATH: ctx.dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(day8Tick.exitCode).toBe(0);

      const day8Session = ctx.db.getSessions().find((s) => s.scheduled_date === day8);
      expect(day8Session).toBeDefined();
      expect(["morning-strength", "morning-cardio"]).toContain(day8Session!.skill_used);
      expect(day8Session!.warmup_video_id).not.toBeNull();
      expect(day8Session!.cooldown_video_id).not.toBeNull();
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
