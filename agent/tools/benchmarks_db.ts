import { defineTool } from "eve/tools";
import { z } from "zod";

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const keyResultInputSchema = z.object({
  id: z.string().min(1).optional(),
  metricType: z.enum([
    "weight",
    "strength_weight",
    "reps",
    "pace_sec",
    "who_minutes",
    "streak_days",
  ]),
  label: z.string().min(1),
  baselineValue: z.number(),
  currentValue: z.number().optional(),
  targetValue: z.number(),
  unit: z.string().min(1),
  source: z.enum(["garmin", "benchmark", "manual"]).default("manual"),
});

export default defineTool({
  description:
    "Read PathFit coaching context and persist baselines, OKRs, strength/cardio benchmarks, activities/debriefs, evening deferrals, rest days, athlete profile updates, and progressive overload / plateau evaluations.",
  inputSchema: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("get_context"),
    }),
    z.object({
      action: z.literal("save_baseline"),
      capturedAt: isoDateSchema.optional(),
      weightLbs: z.number().positive().nullable().optional(),
      vo2Max: z.number().positive().nullable().optional(),
      restingHr: z.number().int().positive().nullable().optional(),
      avgWeeklyIntensityMins: z.number().int().min(0).nullable().optional(),
      baselineHrv: z.number().positive().nullable().optional(),
      benchmarksJson: z.record(z.string(), z.unknown()).nullable().optional(),
    }),
    z.object({
      action: z.literal("upsert_okr"),
      objectiveId: z.string().min(1).optional(),
      title: z.string().min(1),
      startDate: isoDateSchema.optional(),
      targetDate: isoDateSchema,
      status: z.enum(["active", "achieved", "archived"]).default("active"),
      keyResults: z.array(keyResultInputSchema).optional(),
    }),
    z.object({
      action: z.literal("log_benchmark"),
      recordedAt: isoDateSchema.optional(),
      category: z.enum(["strength", "cardio", "bodyweight"]),
      exerciseName: z.string().min(1),
      metricValue: z.number(),
      reps: z.number().int().min(0).nullable().optional(),
      rpe: z.number().int().min(1).max(10).nullable().optional(),
      source: z.enum(["garmin", "chat", "player"]).default("chat"),
      keyResultId: z.string().min(1).optional(),
    }),
    z.object({
      action: z.literal("log_activity"),
      localDate: isoDateSchema.optional(),
      sessionId: z.string().min(1).optional(),
      category: z.enum(["strength", "cardio", "mobility", "other"]),
      durationMin: z.number().positive().optional(),
      durationSec: z.number().int().positive().optional(),
      rpe: z.number().int().min(1).max(10).nullable().optional(),
      trainerNote: z.string().max(1000).nullable().optional(),
      startedAt: z.string().optional(),
    }),
    z.object({
      action: z.literal("defer_to_evening"),
      dateEt: isoDateSchema.optional(),
    }),
    z.object({
      action: z.literal("log_rest_day"),
      dateEt: isoDateSchema.optional(),
    }),
    z.object({
      action: z.literal("update_athlete_profile"),
      name: z.string().min(1).max(120).optional(),
      goalsSummary: z.string().max(1000).optional(),
      preferredStartTimeEt: z.string().max(32).optional(),
      targetWeeklyIntensityMins: z.number().int().min(30).max(1000).optional(),
      targetWeeklyStrengthCount: z.number().int().min(0).max(14).optional(),
      availableEquipment: z.array(z.string().min(1)).optional(),
      injuriesOrNotes: z.string().max(1000).optional(),
      rampModeEnabled: z.boolean().optional(),
      baselineHrv: z.number().positive().optional(),
    }),
    z.object({
      action: z.literal("evaluate_plateaus"),
    }),
  ]),
  async execute(input) {
    const [
      { randomUUID },
      { desc, eq, gte, inArray },
      { ensureAppStateRow, getDb },
      schema,
      coachingRules,
      garminClient,
      sessionService,
    ] = await Promise.all([
      import("node:crypto"),
      import("drizzle-orm"),
      import("../../db"),
      import("../../db/schema"),
      import("../../lib/coaching-rules"),
      import("../../lib/garmin-client"),
      import("../../lib/session-service"),
    ]);

    const db = getDb();
    const now = new Date();
    const todayEt = coachingRules.getEasternDateString(now);

    const serializeState = (s: typeof schema.appState.$inferSelect) => ({
      ...s,
      lastGarminSyncAt: s.lastGarminSyncAt ? s.lastGarminSyncAt.toISOString() : null,
      garminNeedsReauthAlertedAt: s.garminNeedsReauthAlertedAt
        ? s.garminNeedsReauthAlertedAt.toISOString()
        : null,
    });

    switch (input.action) {
      case "get_context": {
        const summary = await sessionService.getDashboardSummary(db, now);
        const todayActiveMins = await garminClient.getActiveMinutesForDate(
          db,
          summary.todayEt
        );
        const trainerNotes14d = summary.recentLogs
          .filter((l) => Boolean(l.trainerNote))
          .map((l) => ({
            localDate: l.localDate,
            category: l.category,
            rpe: l.rpe,
            note: l.trainerNote,
          }));

        return {
          action: input.action,
          todayEt: summary.todayEt,
          todayActiveMins,
          appState: serializeState(summary.appState),
          garminSyncStale: summary.garminSyncStale,
          baseline: summary.baseline,
          recommendation: summary.recommendation,
          overloadSuggestion: summary.overloadSuggestion,
          todaySession: summary.todaySession
            ? {
                id: summary.todaySession.id,
                scheduledDate: summary.todaySession.scheduledDate,
                skillUsed: summary.todaySession.skillUsed,
                status: summary.todaySession.status,
                totalDurationMin: Math.round(
                  summary.todaySession.totalDurationSec / 60
                ),
                completedAt: summary.todaySession.completedAt
                  ? summary.todaySession.completedAt.toISOString()
                  : null,
                createdAt: summary.todaySession.createdAt.toISOString(),
              }
            : null,
          objectives: summary.objectives,
          trainerNotes14d,
          recentLogs: summary.recentLogs.map((l) => ({
            id: l.id,
            localDate: l.localDate,
            source: l.source,
            category: l.category,
            durationMin: Math.round(l.durationSec / 60),
            rpe: l.rpe,
            trainerNote: l.trainerNote,
          })),
          recentBenchmarks: summary.recentBenchmarks,
          videoCount: summary.videoCount,
          enabledChannels: summary.channels
            .filter((c) => c.enabled)
            .map((c) => c.channelName),
        };
      }

      case "save_baseline": {
        await ensureAppStateRow(db);
        const id = `base-${randomUUID()}`;
        const capturedAt = input.capturedAt ?? todayEt;
        const [snapshot] = await db
          .insert(schema.baselineSnapshots)
          .values({
            id,
            capturedAt,
            weightLbs: input.weightLbs ?? null,
            vo2Max: input.vo2Max ?? null,
            restingHr: input.restingHr ?? null,
            avgWeeklyIntensityMins: input.avgWeeklyIntensityMins ?? null,
            benchmarksJson: input.benchmarksJson ?? null,
          })
          .returning();

        if (input.baselineHrv !== undefined && input.baselineHrv !== null) {
          await db
            .update(schema.appState)
            .set({ baselineHrv: input.baselineHrv })
            .where(eq(schema.appState.id, 1));
        }

        return { action: input.action, snapshot, baselineHrv: input.baselineHrv ?? null };
      }

      case "upsert_okr": {
        const objectiveId = input.objectiveId ?? `obj-${randomUUID()}`;
        const startDate = input.startDate ?? todayEt;

        const [existingObj] = await db
          .select()
          .from(schema.objectives)
          .where(eq(schema.objectives.id, objectiveId))
          .limit(1);

        const [objective] = existingObj
          ? await db
              .update(schema.objectives)
              .set({
                title: input.title,
                startDate,
                targetDate: input.targetDate,
                status: input.status,
              })
              .where(eq(schema.objectives.id, objectiveId))
              .returning()
          : await db
              .insert(schema.objectives)
              .values({
                id: objectiveId,
                title: input.title,
                startDate,
                targetDate: input.targetDate,
                status: input.status,
              })
              .returning();

        if (input.keyResults && input.keyResults.length > 0) {
          for (const kr of input.keyResults) {
            const krId = kr.id ?? `kr-${randomUUID()}`;
            const currentValue = kr.currentValue ?? kr.baselineValue;
            const [existingKr] = await db
              .select({ id: schema.keyResults.id })
              .from(schema.keyResults)
              .where(eq(schema.keyResults.id, krId))
              .limit(1);

            if (existingKr) {
              await db
                .update(schema.keyResults)
                .set({
                  objectiveId: objective.id,
                  metricType: kr.metricType,
                  label: kr.label,
                  baselineValue: kr.baselineValue,
                  currentValue,
                  targetValue: kr.targetValue,
                  unit: kr.unit,
                  source: kr.source,
                })
                .where(eq(schema.keyResults.id, krId));
            } else {
              await db.insert(schema.keyResults).values({
                id: krId,
                objectiveId: objective.id,
                metricType: kr.metricType,
                label: kr.label,
                baselineValue: kr.baselineValue,
                currentValue,
                targetValue: kr.targetValue,
                unit: kr.unit,
                source: kr.source,
              });
            }
          }
        }

        const krs = await db
          .select()
          .from(schema.keyResults)
          .where(eq(schema.keyResults.objectiveId, objective.id));

        return {
          action: input.action,
          objective,
          keyResults: krs,
          pacing: coachingRules.computeOkrPacing(objective, krs, now),
        };
      }

      case "log_benchmark": {
        const recordedAt = input.recordedAt ?? todayEt;
        const [benchmark] = await db
          .insert(schema.benchmarks)
          .values({
            id: `bench-${randomUUID()}`,
            recordedAt,
            category: input.category,
            exerciseName: input.exerciseName.trim(),
            metricValue: input.metricValue,
            reps: input.reps ?? null,
            rpe: input.rpe ?? null,
            source: input.source,
          })
          .returning();

        if (input.keyResultId) {
          await db
            .update(schema.keyResults)
            .set({ currentValue: input.metricValue })
            .where(eq(schema.keyResults.id, input.keyResultId));
        }

        const state = await ensureAppStateRow(db);
        const recentBenchmarks = await db
          .select()
          .from(schema.benchmarks)
          .orderBy(desc(schema.benchmarks.recordedAt))
          .limit(20);
        const sinceDate = coachingRules.addDaysToIsoDate(todayEt, -14);
        const recentLogs = await db
          .select({ trainerNote: schema.activityLogs.trainerNote })
          .from(schema.activityLogs)
          .where(gte(schema.activityLogs.localDate, sinceDate));

        const exerciseOnly = recentBenchmarks.filter(
          (b) =>
            b.exerciseName.trim().toLowerCase() ===
            input.exerciseName.trim().toLowerCase()
        );
        const overload = coachingRules.evaluateProgressiveOverload(
          exerciseOnly.length > 0 ? exerciseOnly : recentBenchmarks,
          state.lastOvernightHrv,
          state.baselineHrv,
          recentLogs
            .map((l) => l.trainerNote)
            .filter((n): n is string => Boolean(n))
        );

        return {
          action: input.action,
          benchmark,
          overloadSuggestion: overload,
        };
      }

      case "log_activity": {
        const durationSec =
          input.durationSec ??
          (input.durationMin !== undefined
            ? Math.round(input.durationMin * 60)
            : null);

        if (input.sessionId) {
          const result = await sessionService.completeSessionWithDebrief(
            db,
            input.sessionId,
            {
              rpe: input.rpe ?? null,
              trainerNote: input.trainerNote ?? null,
              durationSecOverride: durationSec,
              categoryOverride: input.category,
            }
          );
          return {
            action: input.action,
            alreadyCompleted: result.alreadyCompleted,
            sessionId: result.session.id,
            status: result.session.status,
            appState: serializeState(result.appState),
          };
        }

        if (durationSec === null || durationSec <= 0) {
          return {
            action: input.action,
            error: "Provide durationMin or durationSec (> 0), or pass sessionId.",
          };
        }

        const result = await sessionService.logManualActivity(db, {
          localDate: input.localDate ?? todayEt,
          category: input.category,
          durationSec,
          rpe: input.rpe ?? null,
          trainerNote: input.trainerNote ?? null,
          startedAt: input.startedAt ?? null,
        });

        return {
          action: input.action,
          activityLog: {
            ...result.log,
            startedAt: result.log.startedAt
              ? result.log.startedAt.toISOString()
              : null,
          },
          appState: serializeState(result.appState),
        };
      }

      case "defer_to_evening": {
        const result = await sessionService.deferToEvening(
          db,
          input.dateEt ?? todayEt
        );
        return {
          action: input.action,
          deferredToEveningDate: result.deferredToEveningDate,
          appState: serializeState(result.appState),
        };
      }

      case "log_rest_day": {
        const result = await sessionService.markRestDay(
          db,
          input.dateEt ?? todayEt
        );
        return {
          action: input.action,
          restDayDate: result.restDayDate,
          appState: serializeState(result.appState),
        };
      }

      case "update_athlete_profile": {
        const state = await ensureAppStateRow(db);
        const mergedProfile = {
          ...(state.athleteProfileJson ?? {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.goalsSummary !== undefined
            ? { goalsSummary: input.goalsSummary }
            : {}),
          ...(input.preferredStartTimeEt !== undefined
            ? { preferredStartTimeEt: input.preferredStartTimeEt }
            : {}),
          ...(input.targetWeeklyIntensityMins !== undefined
            ? { targetWeeklyIntensityMins: input.targetWeeklyIntensityMins }
            : {}),
          ...(input.targetWeeklyStrengthCount !== undefined
            ? { targetWeeklyStrengthCount: input.targetWeeklyStrengthCount }
            : {}),
          ...(input.availableEquipment !== undefined
            ? { availableEquipment: input.availableEquipment }
            : {}),
          ...(input.injuriesOrNotes !== undefined
            ? { injuriesOrNotes: input.injuriesOrNotes }
            : {}),
        };

        const [updatedState] = await db
          .update(schema.appState)
          .set({
            athleteProfileJson: mergedProfile,
            ...(input.rampModeEnabled !== undefined
              ? { rampModeEnabled: input.rampModeEnabled }
              : {}),
            ...(input.baselineHrv !== undefined
              ? { baselineHrv: input.baselineHrv }
              : {}),
          })
          .where(eq(schema.appState.id, 1))
          .returning();

        return {
          action: input.action,
          athleteProfile: updatedState.athleteProfileJson,
          rampModeEnabled: updatedState.rampModeEnabled,
          baselineHrv: updatedState.baselineHrv,
        };
      }

      case "evaluate_plateaus": {
        const state = await ensureAppStateRow(db);
        const recentBenchmarks = await db
          .select()
          .from(schema.benchmarks)
          .orderBy(desc(schema.benchmarks.recordedAt))
          .limit(50);

        const sinceDate = coachingRules.addDaysToIsoDate(todayEt, -14);
        const recentLogs = await db
          .select({ trainerNote: schema.activityLogs.trainerNote })
          .from(schema.activityLogs)
          .where(gte(schema.activityLogs.localDate, sinceDate));
        const notes = recentLogs
          .map((l) => l.trainerNote)
          .filter((n): n is string => Boolean(n));

        const overall = coachingRules.evaluateProgressiveOverload(
          recentBenchmarks,
          state.lastOvernightHrv,
          state.baselineHrv,
          notes
        );

        const grouped = new Map<string, typeof recentBenchmarks>();
        for (const bench of recentBenchmarks) {
          if (bench.category !== "strength") continue;
          const key = bench.exerciseName.trim().toLowerCase();
          const list = grouped.get(key) ?? [];
          list.push(bench);
          grouped.set(key, list);
        }

        const perExercise = Array.from(grouped.values()).map((items) => ({
          exerciseName: items[0].exerciseName,
          entriesCount: items.length,
          latestMetric: items[0].metricValue,
          latestRpe: items[0].rpe,
          decision: coachingRules.evaluateProgressiveOverload(
            items,
            state.lastOvernightHrv,
            state.baselineHrv,
            notes
          ),
        }));

        const activeObjectives = await db
          .select()
          .from(schema.objectives)
          .where(eq(schema.objectives.status, "active"));
        const krRows =
          activeObjectives.length > 0
            ? await db
                .select()
                .from(schema.keyResults)
                .where(
                  inArray(
                    schema.keyResults.objectiveId,
                    activeObjectives.map((o) => o.id)
                  )
                )
            : [];

        const okrPacing = activeObjectives.map((obj) => ({
          title: obj.title,
          ...coachingRules.computeOkrPacing(
            obj,
            krRows.filter((kr) => kr.objectiveId === obj.id),
            now
          ),
        }));

        return {
          action: input.action,
          todayEt,
          hrv: state.lastOvernightHrv,
          baselineHrv: state.baselineHrv,
          overall,
          perExercise,
          okrPacing,
          notesAnalyzed: notes.length,
        };
      }
    }
  },
});
