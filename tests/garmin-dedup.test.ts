import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initDatabaseSchema,
  setDbOverrideForTests,
  type PathFitDb,
} from "../db";
import * as schema from "../db/schema";
import {
  ingestGarminPayload,
  markGarminNeedsReauth,
  syncGarminBaseline,
  syncGarminDaily,
} from "../lib/garmin-client";
import {
  clearGarminTokenCacheForTests,
  fetchGarminBaselineFromPersonalApi,
  fetchGarminDailyFromPersonalApi,
  getGarminKeyExpiryInfo,
  gramsToValidatedLbs,
} from "../lib/garmin-personal-api";
import { getDashboardSummary } from "../lib/session-service";

function makeFakeJwt(expSecondsFromEpoch: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: expSecondsFromEpoch })).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

describe("Garmin deduplication, Personal API & SQLite constraints", () => {
  let sqlite: Database.Database;
  let db: PathFitDb;

  const localDate = "2026-12-18"; // Friday within week starting Mon 2026-12-14
  const syncNow = new Date("2026-12-18T17:00:00Z");

  beforeEach(() => {
    clearGarminTokenCacheForTests();
    sqlite = new Database(":memory:");
    initDatabaseSchema(sqlite);
    db = drizzle(sqlite, { schema });
    setDbOverrideForTests(db, sqlite);
  });

  afterEach(() => {
    clearGarminTokenCacheForTests();
    setDbOverrideForTests(null, null);
    sqlite.close();
  });

  it("merges overlapping Garmin activity within ±45 min into existing YouTube session without double-counting", async () => {
    db.insert(schema.workoutSessions)
      .values({
        id: "sess-1",
        scheduledDate: localDate,
        skillUsed: "morning-strength",
        mainVideoIdsJson: ["vid-1"],
        status: "completed",
        completedAt: new Date("2026-12-18T12:25:00Z"),
      })
      .run();

    db.insert(schema.activityLogs)
      .values({
        id: "log-yt-1",
        localDate,
        startedAt: new Date("2026-12-18T12:00:00Z"),
        source: "youtube",
        category: "strength",
        durationSec: 1500,
        rpe: 7,
        sessionId: "sess-1",
        trainerNote: "Felt steady",
      })
      .run();

    const result = await ingestGarminPayload(
      db,
      {
        localDate,
        sleepHours: 7.4,
        hrv: 61,
        baselineHrv: 60,
        weeklyIntensityMins: 85,
        activities: [
          {
            garminActivityId: "g-overlap-1",
            localDate,
            startedAt: "2026-12-18T12:30:00Z", // +30m within ±45m
            category: "strength",
            durationSec: 1800,
            avgHr: 142,
            calories: 310,
            name: "Indoor Strength Secret Location",
          },
        ],
      },
      { now: syncNow }
    );

    expect(result.status).toBe("connected");
    expect(result.mergedCount).toBe(1);
    expect(result.insertedCount).toBe(0);
    expect(result.skippedDuplicateCount).toBe(0);
    expect(result.weeklyStrengthCount).toBe(1);
    expect(result.weeklyIntensityMins).toBe(85);

    const logs = db.select().from(schema.activityLogs).all();
    expect(logs).toHaveLength(1);
    expect(logs[0].id).toBe("log-yt-1");
    expect(logs[0].source).toBe("youtube");
    expect(logs[0].sessionId).toBe("sess-1");
    expect(logs[0].garminActivityId).toBe("g-overlap-1");
    expect(logs[0].avgHr).toBe(142);
    expect(logs[0].calories).toBe(310);
    expect(logs[0].durationSec).toBe(1800);
    expect(logs[0].trainerNote).toBe("Felt steady");
  });

  it("A-2: NEVER copies untrusted Garmin act.name into activity_logs.trainer_note and does not trigger soreness", async () => {
    db.insert(schema.benchmarks)
      .values({
        id: "bench-high-rpe",
        recordedAt: localDate,
        category: "strength",
        exerciseName: "Deadlift",
        metricValue: 185,
        reps: 5,
        rpe: 9,
        source: "player",
      })
      .run();

    await ingestGarminPayload(
      db,
      {
        localDate,
        hrv: 40,
        baselineHrv: 60, // >= 15% drop
        activities: [
          {
            garminActivityId: "g-sore-name",
            localDate,
            startedAt: "2026-12-18T14:00:00Z",
            category: "cardio",
            durationSec: 1200,
            name: "Sore Legs Recovery Walk near Home Park",
          },
        ],
      },
      { now: syncNow }
    );

    const logs = db.select().from(schema.activityLogs).all();
    expect(logs).toHaveLength(1);
    expect(logs[0].trainerNote).toBeNull();

    const summary = await getDashboardSummary(db, syncNow);
    expect(summary.overloadSuggestion.recommendation).toBe("maintain");
  });

  it("inserts standalone Garmin activity outside ±45 min and increments streak when >= 15 min", async () => {
    db.insert(schema.appState)
      .values({
        id: 1,
        currentStreak: 3,
        longestStreak: 5,
        lastActiveDate: "2026-12-17",
        weeklyIntensityMins: 40,
        weeklyStrengthCount: 0,
      })
      .run();

    db.insert(schema.activityLogs)
      .values({
        id: "log-yt-morning",
        localDate,
        startedAt: new Date("2026-12-18T12:00:00Z"),
        source: "youtube",
        category: "mobility",
        durationSec: 600,
        sessionId: null,
      })
      .run();

    const result = await ingestGarminPayload(
      db,
      {
        localDate,
        weeklyIntensityMins: 90,
        activities: [
          {
            garminActivityId: "g-run-1",
            localDate,
            startedAt: "2026-12-18T14:00:00Z",
            category: "cardio",
            durationSec: 1200,
            avgHr: 158,
            calories: 280,
          },
        ],
      },
      { now: syncNow }
    );

    expect(result.insertedCount).toBe(1);
    expect(result.currentStreak).toBe(4);
    const [state] = db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1))
      .all();
    expect(state.longestStreak).toBe(5);
    expect(state.lastActiveDate).toBe(localDate);
  });

  it("does not increment streak for standalone activity under 15 min with no completed session", async () => {
    db.insert(schema.appState)
      .values({
        id: 1,
        currentStreak: 2,
        longestStreak: 2,
        lastActiveDate: "2026-12-17",
      })
      .run();

    const result = await ingestGarminPayload(
      db,
      {
        localDate,
        activities: [
          {
            garminActivityId: "g-short-walk",
            localDate,
            startedAt: "2026-12-18T15:00:00Z",
            category: "other",
            durationSec: 600,
          },
        ],
      },
      { now: syncNow }
    );

    expect(result.insertedCount).toBe(1);
    expect(result.currentStreak).toBe(2);
  });

  it("handles repeated syncs of the same garminActivityId idempotently", async () => {
    const payload = {
      localDate,
      weeklyIntensityMins: 60,
      activities: [
        {
          garminActivityId: "g-dup-42",
          localDate,
          startedAt: "2026-12-18T13:00:00Z",
          category: "strength" as const,
          durationSec: 1800,
        },
      ],
    };

    const first = await ingestGarminPayload(db, payload, { now: syncNow });
    const second = await ingestGarminPayload(db, payload, {
      now: new Date("2026-12-18T17:15:00Z"),
    });
    expect(first.insertedCount).toBe(1);
    expect(second.insertedCount).toBe(0);
    expect(second.skippedDuplicateCount).toBe(1);
    expect(db.select().from(schema.activityLogs).all()).toHaveLength(1);
  });

  it("enforces atomic 24h needs_reauth cooldown and clears on subsequent success", async () => {
    const t0 = new Date("2026-12-18T17:30:00Z");
    expect((await markGarminNeedsReauth(db, t0)).shouldAlert).toBe(true);
    expect(
      (await markGarminNeedsReauth(db, new Date(t0.getTime() + 60 * 60_000)))
        .shouldAlert
    ).toBe(false);
    const tAfter = new Date(t0.getTime() + 24 * 60 * 60_000 + 60_000);
    expect((await markGarminNeedsReauth(db, tAfter)).shouldAlert).toBe(true);

    await ingestGarminPayload(db, { localDate }, { now: tAfter });
    const recovered = db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1))
      .get();
    expect(recovered?.garminStatus).toBe("connected");
    expect(recovered?.garminNeedsReauthAlertedAt).toBeNull();
  });

  it("converts Garmin weight grams to lbs strictly and rejects kg-like out-of-range values", () => {
    expect(gramsToValidatedLbs(83915)).toBe(185.0);
    expect(gramsToValidatedLbs(83.9)).toBeNull(); // accidental kg rejected
    expect(gramsToValidatedLbs(500_000)).toBeNull(); // > 500 lbs rejected
    expect(gramsToValidatedLbs(-100)).toBeNull();
  });

  it("Personal API: caches JWT, handles 401 re-mint rotation, caps 200 acts, drops act.name, sets redirect:error, handles maxmet 404 gracefully", async () => {
    const expSec = Math.floor(syncNow.getTime() / 1000) + 12 * 3600;
    const jwt1 = makeFakeJwt(expSec);
    const jwt2 = makeFakeJwt(expSec + 3600);
    let tokenCalls = 0;
    let firstSummaryCall = true;
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      const url = input instanceof URL ? input.toString() : String(input);
      if (url.includes("/personal-api-key/token")) {
        tokenCalls += 1;
        expect(new Headers(init?.headers).get("authorization")).toBe("ApiKey test-garmin-key");
        return new Response(JSON.stringify({ token: tokenCalls === 1 ? jwt1 : jwt2 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/hrv-service/")) {
        return new Response(
          JSON.stringify({
            hrvSummaries: [
              { lastNightAvg: 62, baseline: { balancedLow: 55, balancedUpper: 65 } },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/sleep-service/")) {
        return new Response(
          JSON.stringify({ dailySleepDTO: { sleepTimeSeconds: 26640 } }),
          { status: 200 }
        );
      }
      if (url.includes("/usersummary-service/")) {
        if (firstSummaryCall) {
          firstSummaryCall = false;
          // Simulate rotated/stale token -> triggers single re-mint retry!
          return new Response("expired", { status: 401 });
        }
        return new Response(
          JSON.stringify({
            moderateIntensityMinutes: 40,
            vigorousIntensityMinutes: 25,
            restingHeartRate: 52,
          }),
          { status: 200 }
        );
      }
      if (url.includes("/activitylist-service/")) {
        const manyActs = Array.from({ length: 205 }, (_, i) => ({
          activityId: `act-${i}`,
          activityName: `Secret Park Run ${i} ${"x".repeat(300)}`,
          activityType: { typeKey: "running" },
          startTimeGMT: "2026-12-18 14:00:00",
          duration: 1200,
          averageHR: 145,
          calories: 210,
        }));
        return new Response(JSON.stringify(manyActs), { status: 200 });
      }
      if (url.includes("/weight-service/")) {
        return new Response(
          JSON.stringify({ dateWeightList: [{ weight: 83915 }] }),
          { status: 200 }
        );
      }
      if (url.includes("/metrics-service/metrics/maxmet/")) {
        return new Response("not found", { status: 404 });
      }
      return new Response("unknown", { status: 404 });
    }) as unknown as typeof fetch;

    const dailyRes = await fetchGarminDailyFromPersonalApi({
      apiKey: "test-garmin-key",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      localDate,
      fetchImpl: mockFetch,
    });

    expect(dailyRes.ok).toBe(true);
    if (dailyRes.ok) {
      expect(tokenCalls).toBe(2); // initial + 1 re-mint after 401
      expect(dailyRes.data.hrv).toBe(62);
      expect(dailyRes.data.baselineHrv).toBe(60);
      expect(dailyRes.data.sleepHours).toBe(7.4);
      expect(dailyRes.data.weeklyIntensityMins).toBe(90); // 40 + 2*25
      expect(dailyRes.data.activities).toHaveLength(200); // capped from 205
      expect(dailyRes.data.activities?.[0].category).toBe("cardio");
      expect("name" in (dailyRes.data.activities?.[0] ?? {})).toBe(false);
    }

    // Reuses cached jwt2 for baseline sync + tolerates maxmet 404 gracefully!
    const baseRes = await fetchGarminBaselineFromPersonalApi({
      apiKey: "test-garmin-key",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      localDate,
      fetchImpl: mockFetch,
    });
    expect(tokenCalls).toBe(2); // no extra mint!
    expect(baseRes.ok).toBe(true);
    if (baseRes.ok) {
      expect(baseRes.data.weightLbs).toBe(185.0);
      expect(baseRes.data.vo2Max).toBeNull();
      expect(baseRes.data.restingHr).toBe(52);
      expect(baseRes.warnings).toContain("maxmet_unavailable");
    }

    // Every outbound fetch MUST set redirect: "error"
    expect(seenRedirects.length).toBeGreaterThan(0);
    expect(seenRedirects.every((r) => r === "error")).toBe(true);
  });

  it("Personal API: stops immediately on 429 without retry, caps >1MB body, and handles 401/403 needs_reauth", async () => {
    let calls429 = 0;
    const fetch429 = vi.fn(async () => {
      calls429 += 1;
      return new Response("too many", { status: 429 });
    }) as unknown as typeof fetch;

    const r429 = await fetchGarminDailyFromPersonalApi({
      apiKey: "key-429",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      fetchImpl: fetch429,
    });
    expect(r429.ok).toBe(false);
    if (!r429.ok && r429.status === "error") {
      expect(r429.errorCode).toBe("rate_limited");
    }
    expect(calls429).toBe(1);

    const fetchHuge = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/token")) {
        return new Response(
          JSON.stringify({ token: makeFakeJwt(Math.floor(syncNow.getTime() / 1000) + 36000) }),
          { status: 200 }
        );
      }
      return new Response("a".repeat(1_048_577), { status: 200 });
    }) as unknown as typeof fetch;

    const rHuge = await fetchGarminDailyFromPersonalApi({
      apiKey: "key-huge",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      fetchImpl: fetchHuge,
    });
    expect(rHuge).toEqual({
      ok: false,
      status: "error",
      errorCode: "response_too_large",
    });

    const fetch403 = vi.fn(async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    const sync403 = await syncGarminDaily(db, {
      apiKey: "key-403",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      fetchImpl: fetch403,
    });
    expect(sync403.status).toBe("needs_reauth");
    expect(sync403.shouldAlert).toBe(true);
  });

  it("enforces 5-minute cooldown in syncGarminDaily and syncGarminBaseline", async () => {
    await ingestGarminPayload(db, { localDate }, { now: syncNow });
    const mockFetch = vi.fn() as unknown as typeof fetch;

    const tooSoonDaily = await syncGarminDaily(db, {
      apiKey: "unused",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: new Date(syncNow.getTime() + 60_000),
      fetchImpl: mockFetch,
    });
    expect(tooSoonDaily.status).toBe("cooldown");
    expect(tooSoonDaily.retryAfterSec).toBe(240);
    expect(mockFetch).not.toHaveBeenCalled();

    const tooSoonBase = await syncGarminBaseline(db, {
      apiKey: "unused",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: new Date(syncNow.getTime() + 60_000),
      fetchImpl: mockFetch,
    });
    expect(tooSoonBase.status).toBe("cooldown");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("tracks 14-day GARMIN_KEY_EXPIRES_AT warning window", () => {
    const prev = process.env.GARMIN_KEY_EXPIRES_AT;
    try {
      process.env.GARMIN_KEY_EXPIRES_AT = "2026-12-30";
      expect(getGarminKeyExpiryInfo(new Date("2026-12-18T17:00:00Z")).shouldWarn).toBe(true);
      expect(getGarminKeyExpiryInfo(new Date("2026-12-15T17:00:00Z")).shouldWarn).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GARMIN_KEY_EXPIRES_AT;
      else process.env.GARMIN_KEY_EXPIRES_AT = prev;
    }
  });

  it("enforces SQLite CHECK constraints on domain tables", () => {
    expect(() =>
      sqlite.prepare("INSERT INTO app_state (id) VALUES (2)").run()
    ).toThrow(/CHECK/i);
    expect(() =>
      sqlite.prepare("INSERT INTO app_state (id, baseline_hrv) VALUES (1, 5)").run()
    ).toThrow(/CHECK/i);
    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO push_subscriptions (id, endpoint, p256dh, auth) VALUES ('p1', 'http://insecure.example/push', 'k', 'a')"
        )
        .run()
    ).toThrow(/CHECK/i);
    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES ('l1', 'not-a-date', 'manual', 'cardio', 60)"
        )
        .run()
    ).toThrow(/CHECK/i);
  });

  it("returns all_endpoints_unavailable error and does not mark garminStatus connected when all 4 daily endpoints return 404/400", async () => {
    const expSec = Math.floor(syncNow.getTime() / 1000) + 12 * 3600;
    const jwt = makeFakeJwt(expSec);
    let idx = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/personal-api-key/token")) {
        return new Response(JSON.stringify({ token: jwt }), { status: 200 });
      }
      idx += 1;
      return new Response("missing", { status: idx % 2 === 0 ? 400 : 404 });
    }) as unknown as typeof fetch;

    const fetched = await fetchGarminDailyFromPersonalApi({
      apiKey: "all-missing-key",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      localDate,
      fetchImpl: mockFetch,
    });
    expect(fetched).toEqual({
      ok: false,
      status: "error",
      errorCode: "all_endpoints_unavailable",
    });

    const syncRes = await syncGarminDaily(db, {
      apiKey: "all-missing-key",
      baseUrl: "https://personal.connectapi.garmin.com",
      now: syncNow,
      localDate,
      fetchImpl: mockFetch,
      bypassCooldown: true,
    });
    expect(syncRes.status).toBe("error");
    expect(syncRes.error).toBe("all_endpoints_unavailable");
    const state = db
      .select({ garminStatus: schema.appState.garminStatus })
      .from(schema.appState)
      .where(eq(schema.appState.id, 1))
      .get();
    expect(state?.garminStatus).not.toBe("connected");
  });
});
