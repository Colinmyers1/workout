import { describe, expect, it } from "vitest";
import {
  computeNextStreak,
  computeOkrPacing,
  evaluateProgressiveOverload,
  findOverlappingSessionLog,
  getEasternDateString,
  getEasternWeekStart,
  isGarminSyncStale,
  selectFreshVideosForSession,
  selectMorningModality,
  shouldFireFiveMinNudge,
  shouldFireLastCall,
  type BenchmarkLike,
  type VideoLike,
} from "../lib/coaching-rules";

describe("Eastern timezone date helpers", () => {
  it("formats UTC timestamps into America/New_York calendar dates across EST/EDT", () => {
    // 2026-07-04 02:00 UTC is 2026-07-03 22:00 EDT (UTC-4)
    expect(getEasternDateString(new Date("2026-07-04T02:00:00Z"))).toBe(
      "2026-07-03"
    );
    // 2026-07-04 04:00 UTC is 2026-07-04 00:00 EDT
    expect(getEasternDateString(new Date("2026-07-04T04:00:00Z"))).toBe(
      "2026-07-04"
    );
    // 2026-01-15 04:59:59 UTC is 2026-01-14 23:59:59 EST (UTC-5)
    expect(getEasternDateString(new Date("2026-01-15T04:59:59Z"))).toBe(
      "2026-01-14"
    );
    // 2026-01-15 05:00:00 UTC is 2026-01-15 00:00:00 EST
    expect(getEasternDateString(new Date("2026-01-15T05:00:00Z"))).toBe(
      "2026-01-15"
    );
  });

  it("computes Monday-start week boundaries in Eastern Time", () => {
    // Sunday Dec 20, 2026 18:00 EST (23:00 UTC) belongs to week starting Mon Dec 14
    expect(getEasternWeekStart(new Date("2026-12-20T23:00:00Z"))).toBe(
      "2026-12-14"
    );
    // Sunday Dec 20, 2026 23:00 EST (Monday 04:00 UTC) still belongs to week starting Mon Dec 14
    expect(getEasternWeekStart(new Date("2026-12-21T04:00:00Z"))).toBe(
      "2026-12-14"
    );
    // Monday Dec 21, 2026 01:00 EST (06:00 UTC) starts new week Mon Dec 21
    expect(getEasternWeekStart(new Date("2026-12-21T06:00:00Z"))).toBe(
      "2026-12-21"
    );
  });
});

describe("selectMorningModality (2-Week Ramp & Sleep-Aware Downgrade)", () => {
  it("keeps sessions to 10m max streak-saver or mobility while ramp is active (< 7 mornings)", () => {
    const first = selectMorningModality({
      rampModeEnabled: true,
      rampCompletedMornings: 0,
      sleepHours: 7.5,
      hrv: 62,
      baselineHrv: 60,
      weeklyIntensityMins: 0,
      weeklyStrengthCount: 0,
    });
    expect(first.skill).toBe("streak-saver");
    expect(first.bucket).toBe("streak_saver");
    expect(first.maxDurationMin).toBe(10);
    expect(first.downgradedForRecovery).toBe(false);

    const alternating = selectMorningModality({
      rampModeEnabled: true,
      rampCompletedMornings: 6,
      sleepHours: 7.2,
      hrv: 60,
      baselineHrv: 60,
      weeklyIntensityMins: 20,
      weeklyStrengthCount: 0,
      recentSkills: ["streak-saver"],
    });
    expect(alternating.skill).toBe("mobility-recovery");
    expect(alternating.bucket).toBe("mobility");
    expect(alternating.maxDurationMin).toBe(10);
    expect(alternating.downgradedForRecovery).toBe(false);
  });

  it("graduates to full strength/cardio once rampCompletedMornings >= 7", () => {
    const strength = selectMorningModality({
      rampModeEnabled: true,
      rampCompletedMornings: 7,
      sleepHours: 7.4,
      hrv: 60,
      baselineHrv: 60,
      weeklyIntensityMins: 30,
      weeklyStrengthCount: 0,
    });
    expect(strength.skill).toBe("morning-strength");
    expect(strength.bucket).toBe("strength");
    expect(strength.maxDurationMin).toBe(35);

    const cardio = selectMorningModality({
      rampModeEnabled: true,
      rampCompletedMornings: 8,
      sleepHours: 7.4,
      hrv: 60,
      baselineHrv: 60,
      weeklyIntensityMins: 40,
      weeklyStrengthCount: 2,
    });
    expect(cardio.skill).toBe("morning-cardio");
    expect(cardio.bucket).toBe("cardio");
    expect(cardio.maxDurationMin).toBe(30);
  });

  it("downgrades to mobility-recovery when sleep < 6.0h", () => {
    const decision = selectMorningModality({
      rampModeEnabled: false,
      rampCompletedMornings: 10,
      sleepHours: 5.8,
      hrv: 60,
      baselineHrv: 60,
      weeklyIntensityMins: 0,
      weeklyStrengthCount: 0,
    });
    expect(decision.skill).toBe("mobility-recovery");
    expect(decision.bucket).toBe("mobility");
    expect(decision.downgradedForRecovery).toBe(true);
    expect(decision.maxDurationMin).toBe(20);
    expect(decision.reason).toContain("5.8h");

    // Boundary: exactly 6.0h does not downgrade
    const boundary = selectMorningModality({
      rampModeEnabled: false,
      rampCompletedMornings: 10,
      sleepHours: 6.0,
      hrv: 60,
      baselineHrv: 60,
      weeklyIntensityMins: 0,
      weeklyStrengthCount: 0,
    });
    expect(boundary.downgradedForRecovery).toBe(false);
    expect(boundary.skill).toBe("morning-strength");
  });

  it("downgrades to mobility-recovery when HRV drops >= 15% below baseline", () => {
    const exact15 = selectMorningModality({
      rampModeEnabled: false,
      rampCompletedMornings: 10,
      sleepHours: 7.5,
      hrv: 51,
      baselineHrv: 60,
      weeklyIntensityMins: 0,
      weeklyStrengthCount: 0,
    });
    expect(exact15.skill).toBe("mobility-recovery");
    expect(exact15.downgradedForRecovery).toBe(true);
    expect(exact15.reason).toContain("15%");

    // Both low sleep and HRV drop during ramp caps duration to 10m
    const rampRecovery = selectMorningModality({
      rampModeEnabled: true,
      rampCompletedMornings: 2,
      sleepHours: 5.2,
      hrv: 45,
      baselineHrv: 60,
      weeklyIntensityMins: 0,
      weeklyStrengthCount: 0,
    });
    expect(rampRecovery.skill).toBe("mobility-recovery");
    expect(rampRecovery.downgradedForRecovery).toBe(true);
    expect(rampRecovery.maxDurationMin).toBe(10);
    expect(rampRecovery.reason).toContain("5.2h");
    expect(rampRecovery.reason).toContain("25%");

    // ~13.3% drop does not downgrade
    const mildDip = selectMorningModality({
      rampModeEnabled: false,
      rampCompletedMornings: 10,
      sleepHours: 7.5,
      hrv: 52,
      baselineHrv: 60,
      weeklyIntensityMins: 0,
      weeklyStrengthCount: 0,
    });
    expect(mildDip.downgradedForRecovery).toBe(false);
  });

  it("avoids back-to-back strength days and rotates to core when targets are met", () => {
    const afterStrength = selectMorningModality({
      rampModeEnabled: false,
      rampCompletedMornings: 12,
      sleepHours: 7.5,
      hrv: 60,
      baselineHrv: 60,
      weeklyIntensityMins: 160,
      weeklyStrengthCount: 1,
      recentSkills: ["morning-strength"],
    });
    expect(afterStrength.skill).toBe("core-stability");
    expect(afterStrength.bucket).toBe("core");
  });
});

describe("evaluateProgressiveOverload", () => {
  it("recommends +5 lbs / tier up when RPE <= 6 for 2+ consecutive sessions", () => {
    const benchmarks: BenchmarkLike[] = [
      {
        exerciseName: "Goblet Squat",
        category: "strength",
        metricValue: 40,
        reps: 10,
        rpe: 6,
        recordedAt: "2026-12-16",
      },
      {
        exerciseName: "Goblet Squat",
        category: "strength",
        metricValue: 40,
        reps: 10,
        rpe: 5,
        recordedAt: "2026-12-18",
      },
    ];

    const decision = evaluateProgressiveOverload(benchmarks, 60, 60, []);
    expect(decision.recommendation).toBe("progress");
    expect(decision.weightDeltaLbs).toBe(5);
    expect(decision.tierDelta).toBe(1);
    expect(decision.suggestedSkill).toBe("morning-strength");
    expect(decision.exerciseName).toBe("Goblet Squat");
  });

  it("triggers deload_mobility when HRV drops >= 15%, RPE >= 9, and soreness is noted", () => {
    const benchmarks: BenchmarkLike[] = [
      {
        exerciseName: "Romanian Deadlift",
        category: "strength",
        metricValue: 95,
        reps: 8,
        rpe: 9,
        recordedAt: "2026-12-18",
      },
    ];

    const decision = evaluateProgressiveOverload(benchmarks, 50, 60, [
      "Hamstrings feel very sore and heavy legs today",
    ]);
    expect(decision.recommendation).toBe("deload_mobility");
    expect(decision.weightDeltaLbs).toBe(0);
    expect(decision.tierDelta).toBe(-1);
    expect(decision.suggestedSkill).toBe("mobility-recovery");
  });

  it("maintains current load when signals are mixed or insufficient", () => {
    const mixed: BenchmarkLike[] = [
      {
        exerciseName: "Dumbbell Press",
        category: "strength",
        metricValue: 35,
        reps: 10,
        rpe: 6,
        recordedAt: "2026-12-15",
      },
      {
        exerciseName: "Dumbbell Press",
        category: "strength",
        metricValue: 35,
        reps: 10,
        rpe: 7,
        recordedAt: "2026-12-18",
      },
    ];
    expect(evaluateProgressiveOverload(mixed, 60, 60, []).recommendation).toBe(
      "maintain"
    );

    // High RPE + HRV drop WITHOUT soreness note does not trigger deload
    const highRpeNoSoreness: BenchmarkLike[] = [
      {
        exerciseName: "Back Squat",
        category: "strength",
        metricValue: 185,
        reps: 5,
        rpe: 9,
        recordedAt: "2026-12-18",
      },
    ];
    expect(
      evaluateProgressiveOverload(highRpeNoSoreness, 48, 60, ["Felt crisp"])
        .recommendation
    ).toBe("maintain");
  });

  it("NEW-1: maintains load when two different strength exercises log RPE <= 6", () => {
    const crossExercise: BenchmarkLike[] = [
      {
        exerciseName: "Push-up",
        category: "strength",
        metricValue: 1,
        reps: 15,
        rpe: 5,
        recordedAt: "2026-12-10",
      },
      {
        exerciseName: "Goblet Squat",
        category: "strength",
        metricValue: 40,
        reps: 10,
        rpe: 6,
        recordedAt: "2026-12-12",
      },
    ];

    const decision = evaluateProgressiveOverload(crossExercise, 60, 60, []);
    expect(decision.recommendation).toBe("maintain");
    expect(decision.weightDeltaLbs).toBe(0);
    expect(decision.tierDelta).toBe(0);
  });

  it("progresses case-insensitively on the same normalized exercise name", () => {
    const sameNormalized: BenchmarkLike[] = [
      {
        exerciseName: "  goblet squat ",
        category: "strength",
        metricValue: 40,
        reps: 10,
        rpe: 6,
        recordedAt: "2026-12-10",
      },
      {
        exerciseName: "Goblet Squat",
        category: "strength",
        metricValue: 40,
        reps: 10,
        rpe: 5,
        recordedAt: "2026-12-12",
      },
    ];

    const decision = evaluateProgressiveOverload(sameNormalized, 60, 60, []);
    expect(decision.recommendation).toBe("progress");
    expect(decision.weightDeltaLbs).toBe(5);
  });
});

describe("computeOkrPacing", () => {
  const baseObjective = {
    id: "obj-q1",
    title: "Q1 Strength & Aerobic Base",
    startDate: "2026-10-01",
    targetDate: "2026-12-30", // 90-day span
    status: "active",
  };
  // Midpoint: day 45 of 90 => expectedPacePercent = 50%
  const midpoint = new Date("2026-11-15T17:00:00Z");

  it("computes increasing and decreasing key results accurately", () => {
    const result = computeOkrPacing(
      baseObjective,
      [
        {
          id: "kr-strength",
          label: "Goblet Squat",
          metricType: "strength_weight",
          baselineValue: 40,
          currentValue: 50,
          targetValue: 60,
          unit: "lbs",
        },
        {
          id: "kr-weight",
          label: "Bodyweight",
          metricType: "weight",
          baselineValue: 200,
          currentValue: 190,
          targetValue: 180,
          unit: "lbs",
        },
        {
          id: "kr-pace",
          label: "Mile Pace",
          metricType: "pace_sec",
          baselineValue: 540,
          currentValue: 510,
          targetValue: 480,
          unit: "sec",
        },
        {
          id: "kr-who",
          label: "Weekly WHO Minutes",
          metricType: "who_minutes",
          baselineValue: 60,
          currentValue: 105,
          targetValue: 150,
          unit: "min",
        },
      ],
      midpoint
    );

    expect(result.expectedPacePercent).toBe(50);
    expect(result.percentComplete).toBe(50);
    expect(result.status).toBe("on_track");
    expect(result.keyResults.map((kr) => kr.percentComplete)).toEqual([
      50, 50, 50, 50,
    ]);
  });

  it("classifies ahead, behind, and achieved statuses properly", () => {
    const ahead = computeOkrPacing(
      baseObjective,
      [
        {
          id: "kr-1",
          label: "Strength",
          metricType: "strength_weight",
          baselineValue: 100,
          currentValue: 160,
          targetValue: 200,
          unit: "lbs",
        },
      ],
      midpoint
    );
    expect(ahead.status).toBe("ahead");
    expect(ahead.percentComplete).toBe(60);

    const behind = computeOkrPacing(
      baseObjective,
      [
        {
          id: "kr-2",
          label: "Mile Pace",
          metricType: "pace_sec",
          baselineValue: 600,
          currentValue: 576,
          targetValue: 480,
          unit: "sec",
        },
      ],
      midpoint
    );
    expect(behind.percentComplete).toBe(20);
    expect(behind.status).toBe("behind");

    const achieved = computeOkrPacing(
      baseObjective,
      [
        {
          id: "kr-3",
          label: "Weight",
          metricType: "weight",
          baselineValue: 195,
          currentValue: 178,
          targetValue: 180,
          unit: "lbs",
        },
      ],
      midpoint
    );
    expect(achieved.percentComplete).toBe(100);
    expect(achieved.status).toBe("achieved");
    expect(achieved.keyResults[0].achieved).toBe(true);
  });

  it("clamps negative progress to 0 and handles zero-span targets", () => {
    const regressed = computeOkrPacing(
      baseObjective,
      [
        {
          id: "kr-reg",
          label: "Weight",
          metricType: "weight",
          baselineValue: 190,
          currentValue: 195,
          targetValue: 180,
          unit: "lbs",
        },
      ],
      midpoint
    );
    expect(regressed.percentComplete).toBe(0);
    expect(regressed.status).toBe("behind");

    const achievedByStatus = computeOkrPacing(
      { ...baseObjective, status: "achieved" },
      [],
      midpoint
    );
    expect(achievedByStatus.percentComplete).toBe(100);
    expect(achievedByStatus.status).toBe("achieved");
  });
});

describe("selectFreshVideosForSession (21-day exclusion & fallback)", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

  const catalog: VideoLike[] = [
    {
      id: "wu-1",
      youtubeId: "wu1",
      channelName: "FitnessBlender",
      title: "Warmup 1",
      bucket: "warmup",
      difficultyTier: 1,
      durationSec: 300,
      lastPlayedAt: daysAgo(2),
    },
    {
      id: "wu-2",
      youtubeId: "wu2",
      channelName: "Caroline Girvan",
      title: "Warmup 2",
      bucket: "warmup",
      difficultyTier: 1,
      durationSec: 300,
      lastPlayedAt: daysAgo(30),
    },
    {
      id: "cd-1",
      youtubeId: "cd1",
      channelName: "Heather Robertson",
      title: "Cooldown 1",
      bucket: "cooldown",
      difficultyTier: 1,
      durationSec: 300,
      lastPlayedAt: null,
    },
    {
      id: "str-recent",
      youtubeId: "s1",
      channelName: "Juice & Toya",
      title: "Strength Recent",
      bucket: "strength",
      difficultyTier: 2,
      durationSec: 1800,
      lastPlayedAt: daysAgo(5),
    },
    {
      id: "str-old",
      youtubeId: "s2",
      channelName: "Heather Robertson",
      title: "Strength Old",
      bucket: "strength",
      difficultyTier: 2,
      durationSec: 1800,
      lastPlayedAt: daysAgo(25),
    },
  ];

  it("excludes videos played within 21 days when fresh options exist", () => {
    const picked = selectFreshVideosForSession(catalog, {
      bucket: "strength",
      difficultyTier: 2,
      targetDurationSec: 2400,
      now,
      excludeDays: 21,
    });
    expect(picked.usedFallbackForFreshness).toBe(false);
    expect(picked.warmup?.id).toBe("wu-2");
    expect(picked.main.map((v) => v.id)).toEqual(["str-old"]);
    expect(picked.cooldown?.id).toBe("cd-1");
  });

  it("gracefully falls back to least-recently-played when all videos were played within 21 days", () => {
    const allRecent: VideoLike[] = [
      {
        id: "ss-newest",
        youtubeId: "ss1",
        channelName: "Tom Merrick",
        title: "5m Mobility A",
        bucket: "streak_saver",
        difficultyTier: 1,
        durationSec: 300,
        lastPlayedAt: daysAgo(2),
      },
      {
        id: "ss-oldest",
        youtubeId: "ss2",
        channelName: "Tom Merrick",
        title: "5m Mobility B",
        bucket: "streak_saver",
        difficultyTier: 1,
        durationSec: 300,
        lastPlayedAt: daysAgo(19),
      },
    ];

    const picked = selectFreshVideosForSession(allRecent, {
      bucket: "streak_saver",
      difficultyTier: 1,
      targetDurationSec: 600,
      now,
      excludeDays: 21,
    });
    expect(picked.usedFallbackForFreshness).toBe(true);
    expect(picked.warmup).toBeNull();
    expect(picked.cooldown).toBeNull();
    expect(picked.main.map((v) => v.id)).toEqual(["ss-oldest"]);
  });
});

describe("Schedule guards & streak helpers", () => {
  const today = "2026-12-20";

  it("guards 5-minute morning nudge correctly", () => {
    expect(
      shouldFireFiveMinNudge(
        { scheduledDate: today, status: "pending" },
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(true);

    expect(
      shouldFireFiveMinNudge(
        null,
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(true);

    expect(
      shouldFireFiveMinNudge(
        { scheduledDate: today, status: "completed" },
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(false);

    expect(
      shouldFireFiveMinNudge(
        { scheduledDate: today, status: "pending" },
        { restDayDate: today, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(false);

    expect(
      shouldFireFiveMinNudge(
        { scheduledDate: today, status: "pending" },
        { restDayDate: null, deferredToEveningDate: today, lastActiveDate: null },
        today
      )
    ).toBe(false);

    expect(
      shouldFireFiveMinNudge(
        { scheduledDate: today, status: "pending" },
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: today },
        today
      )
    ).toBe(false);
  });

  it("guards evening last-call nudge correctly", () => {
    expect(
      shouldFireLastCall(
        10,
        { scheduledDate: today, status: "pending" },
        { restDayDate: null, deferredToEveningDate: today, lastActiveDate: null },
        today
      )
    ).toBe(true);

    expect(
      shouldFireLastCall(
        15,
        { scheduledDate: today, status: "pending" },
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(false);

    expect(
      shouldFireLastCall(
        0,
        { scheduledDate: today, status: "completed" },
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(false);

    expect(
      shouldFireLastCall(
        0,
        null,
        { restDayDate: today, deferredToEveningDate: null, lastActiveDate: null },
        today
      )
    ).toBe(false);

    expect(
      shouldFireLastCall(
        0,
        null,
        { restDayDate: null, deferredToEveningDate: null, lastActiveDate: today },
        today
      )
    ).toBe(false);
  });

  it("detects stale Garmin syncs for Vercel Hobby 15m jitter recovery", () => {
    const now = new Date("2026-12-20T22:45:00Z");
    expect(isGarminSyncStale(null, now)).toBe(true);
    expect(isGarminSyncStale(undefined, now)).toBe(true);
    expect(isGarminSyncStale(new Date("2026-12-20T22:16:00Z"), now, 30)).toBe(
      false
    );
    expect(isGarminSyncStale(new Date("2026-12-20T22:14:59Z"), now, 30)).toBe(
      true
    );
  });

  it("matches overlapping YouTube logs within ±45 minutes", () => {
    const logs = [
      {
        id: "yt-1",
        localDate: today,
        startedAt: "2026-12-20T12:00:00Z",
        source: "youtube",
        category: "strength",
        durationSec: 1500,
        garminActivityId: null,
      },
    ];
    expect(
      findOverlappingSessionLog("2026-12-20T12:45:00Z", today, logs, 45)?.id
    ).toBe("yt-1");
    expect(
      findOverlappingSessionLog("2026-12-20T12:46:00Z", today, logs, 45)
    ).toBeNull();
  });

  it("handles consecutive streaks, rest-day bridges, freezes, and 7-day freeze awards", () => {
    const consecutive = computeNextStreak(
      {
        currentStreak: 6,
        longestStreak: 6,
        streakFreezes: 0,
        lastActiveDate: "2026-12-19",
        restDayDate: null,
      },
      "2026-12-20",
      true
    );
    expect(consecutive.currentStreak).toBe(7);
    expect(consecutive.longestStreak).toBe(7);
    expect(consecutive.streakFreezes).toBe(1);
    expect(consecutive.freezeEarned).toBe(true);

    const freezeBridge = computeNextStreak(
      {
        currentStreak: 5,
        longestStreak: 5,
        streakFreezes: 1,
        lastActiveDate: "2026-12-18",
        restDayDate: null,
      },
      "2026-12-20",
      true
    );
    expect(freezeBridge.currentStreak).toBe(6);
    expect(freezeBridge.streakFreezes).toBe(0);
    expect(freezeBridge.freezeConsumed).toBe(true);

    const restBridge = computeNextStreak(
      {
        currentStreak: 4,
        longestStreak: 4,
        streakFreezes: 0,
        lastActiveDate: "2026-12-18",
        restDayDate: "2026-12-19",
      },
      "2026-12-20",
      true
    );
    expect(restBridge.currentStreak).toBe(5);
    expect(restBridge.freezeConsumed).toBe(false);
  });
});
