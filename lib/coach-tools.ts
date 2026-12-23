import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import { ensureAppStateRow, type PathFitDb } from "../db";
import * as schema from "../db/schema";
import {
  addDaysToIsoDate,
  computeOkrPacing,
  evaluateProgressiveOverload,
  getEasternDateString,
  selectFreshVideosForSession,
  type SkillName,
  type VideoBucket,
} from "./coaching-rules";
import { getActiveMinutesForDate } from "./activity-stats";
import { generateCoachReply } from "./coach-llm";
import {
  buildCoachSystemPrompt,
  buildDeterministicCoachReply,
  type CompactCoachContext,
} from "./coach-prompt";
import { isValidIsoCalendarDate } from "./security";
import {
  completeSessionWithDebrief,
  createWorkoutSession,
  deferToEvening,
  getDashboardSummary,
  listEnabledChannelVideos,
  logManualActivity,
  markRestDay,
} from "./session-service";

export const MAX_BENCHMARKS_JSON_BYTES = 16_384;
export const MAX_PROPOSED_ACTION_STORAGE_BYTES = 8_192;
export const MAX_ATHLETE_PROFILE_BYTES = 8_192;
export const MAX_CHAT_MESSAGE_CHARS = 4_000;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const SAFE_RECORD_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type ProposedAction =
  | {
      type: "update_athlete_profile";
      summary: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
      payload: {
        name?: string;
        goalsSummary?: string;
        preferredStartTimeEt?: string;
        targetWeeklyIntensityMins?: number;
        targetWeeklyStrengthCount?: number;
        availableEquipment?: string[];
        injuriesOrNotes?: string;
        rampModeEnabled?: boolean;
        baselineHrv?: number | null;
      };
    }
  | {
      type: "save_baseline";
      summary: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
      payload: {
        capturedAt: string;
        weightLbs?: number | null;
        vo2Max?: number | null;
        restingHr?: number | null;
        avgWeeklyIntensityMins?: number | null;
        baselineHrv?: number | null;
        benchmarksJson?: Record<string, unknown> | null;
      };
    }
  | {
      type: "upsert_okr";
      summary: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
      payload: {
        objectiveId?: string;
        title: string;
        startDate: string;
        targetDate: string;
        status: "active" | "achieved" | "archived";
        keyResults: Array<{
          id?: string;
          metricType:
            | "weight"
            | "strength_weight"
            | "reps"
            | "pace_sec"
            | "who_minutes"
            | "streak_days";
          label: string;
          baselineValue: number;
          currentValue: number;
          targetValue: number;
          unit: string;
          source: "garmin" | "benchmark" | "manual";
        }>;
      };
    }
  | {
      type: "log_benchmark";
      summary: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
      payload: {
        recordedAt: string;
        category: "strength" | "cardio" | "bodyweight";
        exerciseName: string;
        metricValue: number;
        reps?: number | null;
        rpe?: number | null;
        source: "garmin" | "chat" | "player";
        keyResultId?: string;
      };
    };

export interface SerializedChatMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  proposedAction: ProposedAction | null;
  actionStatus: "none" | "pending" | "confirmed" | "rejected";
  createdAt: string;
}

export function isValidConversationId(id: string): boolean {
  return typeof id === "string" && CONVERSATION_ID_RE.test(id);
}

function jsonByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  if (depth > 8) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_JSON_KEYS.has(key) || hasForbiddenKeys(obj[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

function truncateText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return trimmed.slice(0, maxChars).trimEnd();
}

const isoCalendarDateSchema = z
  .string()
  .refine(isValidIsoCalendarDate, "Invalid calendar date");

const safeRecordIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(SAFE_RECORD_ID_RE, "Invalid identifier");

const summarySchema = z.string().trim().min(1).max(500);

const benchmarksJsonSchema = z
  .record(z.string().max(120), z.unknown())
  .refine((val) => !hasForbiddenKeys(val), "Forbidden key in benchmarksJson")
  .refine(
    (val) => jsonByteLength(val) <= MAX_BENCHMARKS_JSON_BYTES,
    `benchmarksJson exceeds ${MAX_BENCHMARKS_JSON_BYTES} bytes`
  );

export const updateAthleteProfilePayloadSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    goalsSummary: z.string().trim().max(1000).optional(),
    preferredStartTimeEt: z.string().trim().max(32).optional(),
    targetWeeklyIntensityMins: z.number().int().min(30).max(1000).optional(),
    targetWeeklyStrengthCount: z.number().int().min(0).max(14).optional(),
    availableEquipment: z
      .array(z.string().trim().min(1).max(80))
      .max(30)
      .optional(),
    injuriesOrNotes: z.string().trim().max(1000).optional(),
    rampModeEnabled: z.boolean().optional(),
    baselineHrv: z.number().finite().min(15).max(200).nullable().optional(),
  })
  .strict()
  .refine(
    (val) => Object.values(val).some((v) => v !== undefined),
    "At least one profile field is required"
  );

export const saveBaselinePayloadSchema = z
  .object({
    capturedAt: isoCalendarDateSchema,
    weightLbs: z.number().finite().min(50).max(500).nullable().optional(),
    vo2Max: z.number().finite().min(10).max(100).nullable().optional(),
    restingHr: z.number().int().min(25).max(160).nullable().optional(),
    avgWeeklyIntensityMins: z
      .number()
      .int()
      .min(0)
      .max(10_080)
      .nullable()
      .optional(),
    baselineHrv: z.number().finite().min(15).max(200).nullable().optional(),
    benchmarksJson: benchmarksJsonSchema.nullable().optional(),
  })
  .strict();

export const keyResultPayloadSchema = z
  .object({
    id: safeRecordIdSchema.optional(),
    metricType: z.enum([
      "weight",
      "strength_weight",
      "reps",
      "pace_sec",
      "who_minutes",
      "streak_days",
    ]),
    label: z.string().trim().min(1).max(200),
    baselineValue: z.number().finite().min(-100_000).max(100_000),
    currentValue: z.number().finite().min(-100_000).max(100_000),
    targetValue: z.number().finite().min(-100_000).max(100_000),
    unit: z.string().trim().min(1).max(32),
    source: z.enum(["garmin", "benchmark", "manual"]),
  })
  .strict();

export const upsertOkrPayloadSchema = z
  .object({
    objectiveId: safeRecordIdSchema.optional(),
    title: z.string().trim().min(1).max(200),
    startDate: isoCalendarDateSchema,
    targetDate: isoCalendarDateSchema,
    status: z.enum(["active", "achieved", "archived"]),
    keyResults: z.array(keyResultPayloadSchema).max(10),
  })
  .strict()
  .refine(
    (val) => val.targetDate >= val.startDate,
    "targetDate must be on or after startDate"
  );

export const logBenchmarkPayloadSchema = z
  .object({
    recordedAt: isoCalendarDateSchema,
    category: z.enum(["strength", "cardio", "bodyweight"]),
    exerciseName: z.string().trim().min(1).max(120),
    metricValue: z.number().finite().gt(0).max(2000),
    reps: z.number().int().min(1).max(500).nullable().optional(),
    rpe: z.number().int().min(1).max(10).nullable().optional(),
    source: z.enum(["garmin", "chat", "player"]).default("chat"),
    keyResultId: safeRecordIdSchema.optional(),
  })
  .strict();

const previewRecordSchema = z.record(z.string().max(120), z.unknown());

export const proposedActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("update_athlete_profile"),
    summary: summarySchema,
    before: previewRecordSchema.nullable(),
    after: previewRecordSchema,
    payload: updateAthleteProfilePayloadSchema,
  }),
  z.object({
    type: z.literal("save_baseline"),
    summary: summarySchema,
    before: previewRecordSchema.nullable(),
    after: previewRecordSchema,
    payload: saveBaselinePayloadSchema,
  }),
  z.object({
    type: z.literal("upsert_okr"),
    summary: summarySchema,
    before: previewRecordSchema.nullable(),
    after: previewRecordSchema,
    payload: upsertOkrPayloadSchema,
  }),
  z.object({
    type: z.literal("log_benchmark"),
    summary: summarySchema,
    before: previewRecordSchema.nullable(),
    after: previewRecordSchema,
    payload: logBenchmarkPayloadSchema,
  }),
]);

export const benchmarksDbInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("get_context") }),
  z.object({
    action: z.literal("save_baseline"),
    capturedAt: isoCalendarDateSchema.optional(),
    weightLbs: z.number().finite().min(50).max(500).nullable().optional(),
    vo2Max: z.number().finite().min(10).max(100).nullable().optional(),
    restingHr: z.number().int().min(25).max(160).nullable().optional(),
    avgWeeklyIntensityMins: z
      .number()
      .int()
      .min(0)
      .max(10_080)
      .nullable()
      .optional(),
    baselineHrv: z.number().finite().min(15).max(200).nullable().optional(),
    benchmarksJson: benchmarksJsonSchema.nullable().optional(),
  }),
  z.object({
    action: z.literal("upsert_okr"),
    objectiveId: safeRecordIdSchema.optional(),
    title: z.string().trim().min(1).max(200),
    startDate: isoCalendarDateSchema.optional(),
    targetDate: isoCalendarDateSchema,
    status: z.enum(["active", "achieved", "archived"]).default("active"),
    keyResults: z
      .array(
        z.object({
          id: safeRecordIdSchema.optional(),
          metricType: z.enum([
            "weight",
            "strength_weight",
            "reps",
            "pace_sec",
            "who_minutes",
            "streak_days",
          ]),
          label: z.string().trim().min(1).max(200),
          baselineValue: z.number().finite().min(-100_000).max(100_000),
          currentValue: z.number().finite().min(-100_000).max(100_000).optional(),
          targetValue: z.number().finite().min(-100_000).max(100_000),
          unit: z.string().trim().min(1).max(32),
          source: z.enum(["garmin", "benchmark", "manual"]).default("manual"),
        })
      )
      .max(10)
      .default([]),
  }),
  z.object({
    action: z.literal("log_benchmark"),
    recordedAt: isoCalendarDateSchema.optional(),
    category: z.enum(["strength", "cardio", "bodyweight"]),
    exerciseName: z.string().trim().min(1).max(120),
    metricValue: z.number().finite().gt(0).max(2000),
    reps: z.number().int().min(1).max(500).nullable().optional(),
    rpe: z.number().int().min(1).max(10).nullable().optional(),
    source: z.enum(["garmin", "chat", "player"]).default("chat"),
    keyResultId: safeRecordIdSchema.optional(),
  }),
  z.object({
    action: z.literal("log_activity"),
    localDate: isoCalendarDateSchema.optional(),
    sessionId: safeRecordIdSchema.optional(),
    category: z.enum(["strength", "cardio", "mobility", "other"]),
    durationMin: z.number().finite().min(1).max(480).optional(),
    durationSec: z.number().int().min(60).max(28_800).optional(),
    rpe: z.number().int().min(1).max(10).nullable().optional(),
    trainerNote: z.string().max(1000).nullable().optional(),
    startedAt: z.string().max(64).optional(),
  }),
  z.object({
    action: z.literal("defer_to_evening"),
    dateEt: isoCalendarDateSchema.optional(),
  }),
  z.object({
    action: z.literal("log_rest_day"),
    dateEt: isoCalendarDateSchema.optional(),
  }),
  z.object({
    action: z.literal("update_athlete_profile"),
    name: z.string().trim().min(1).max(120).optional(),
    goalsSummary: z.string().trim().max(1000).optional(),
    preferredStartTimeEt: z.string().trim().max(32).optional(),
    targetWeeklyIntensityMins: z.number().int().min(30).max(1000).optional(),
    targetWeeklyStrengthCount: z.number().int().min(0).max(14).optional(),
    availableEquipment: z
      .array(z.string().trim().min(1).max(80))
      .max(30)
      .optional(),
    injuriesOrNotes: z.string().trim().max(1000).optional(),
    rampModeEnabled: z.boolean().optional(),
    baselineHrv: z.number().finite().min(15).max(200).nullable().optional(),
  }),
  z.object({ action: z.literal("evaluate_plateaus") }),
]);

export type BenchmarksDbInput = z.infer<typeof benchmarksDbInputSchema>;

export function serializeChatMessage(
  row: typeof schema.chatMessages.$inferSelect
): SerializedChatMessage {
  let proposedAction: ProposedAction | null = null;
  if (row.proposedActionJson) {
    const parsed = proposedActionSchema.safeParse(row.proposedActionJson);
    if (parsed.success) {
      proposedAction = parsed.data;
    }
  }
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role,
    content: row.content,
    proposedAction,
    actionStatus: row.actionStatus,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Builds a compact, sanitized coaching context for deterministic replies and local Ollama.
 * Excludes raw Garmin activity names, emails, tokens, and unbounded arrays (A-6).
 */
export async function buildCompactCoachContext(
  db: PathFitDb,
  now: Date = new Date()
): Promise<CompactCoachContext> {
  const summary = await getDashboardSummary(db, now);
  const todayActiveMins = getActiveMinutesForDate(db, summary.todayEt);
  const profile = summary.appState.athleteProfileJson ?? null;

  // Strictly exclude Garmin-sourced logs from trainerNotes14d so no external activity name leaks.
  const trainerNotes14d = summary.recentLogs
    .filter((l) => l.source !== "garmin" && Boolean(l.trainerNote))
    .slice(0, 8)
    .map((l) => ({
      localDate: l.localDate,
      category: l.category,
      rpe: l.rpe ?? null,
      note: truncateText(l.trainerNote ?? "", 240),
    }));

  return {
    todayEt: summary.todayEt,
    todayActiveMins,
    garminStatus: summary.appState.garminStatus,
    garminSyncStale: summary.garminSyncStale,
    rampModeEnabled: Boolean(summary.appState.rampModeEnabled),
    rampCompletedMornings: summary.appState.rampCompletedMornings,
    deferredToEveningDate: summary.appState.deferredToEveningDate ?? null,
    restDayDate: summary.appState.restDayDate ?? null,
    currentStreak: summary.appState.currentStreak,
    longestStreak: summary.appState.longestStreak,
    streakFreezes: summary.appState.streakFreezes,
    lastActiveDate: summary.appState.lastActiveDate ?? null,
    weeklyIntensityMins: summary.appState.weeklyIntensityMins,
    weeklyStrengthCount: summary.appState.weeklyStrengthCount,
    targetWeeklyIntensityMins: profile?.targetWeeklyIntensityMins ?? 150,
    targetWeeklyStrengthCount: profile?.targetWeeklyStrengthCount ?? 2,
    lastOvernightSleepHours: summary.appState.lastOvernightSleepHours ?? null,
    lastOvernightHrv: summary.appState.lastOvernightHrv ?? null,
    baselineHrv: summary.appState.baselineHrv ?? null,
    athleteProfile: profile
      ? {
          ...(typeof profile.name === "string" ? { name: profile.name } : {}),
          ...(typeof profile.goalsSummary === "string"
            ? { goalsSummary: truncateText(profile.goalsSummary, 300) }
            : {}),
          ...(typeof profile.preferredStartTimeEt === "string"
            ? { preferredStartTimeEt: profile.preferredStartTimeEt }
            : {}),
          ...(Array.isArray(profile.availableEquipment)
            ? { availableEquipment: profile.availableEquipment.slice(0, 15) }
            : {}),
          ...(typeof profile.injuriesOrNotes === "string"
            ? { injuriesOrNotes: truncateText(profile.injuriesOrNotes, 300) }
            : {}),
        }
      : null,
    hasBaseline: summary.baseline !== null,
    todaySession: summary.todaySession
      ? {
          id: summary.todaySession.id,
          scheduledDate: summary.todaySession.scheduledDate,
          skillUsed: summary.todaySession.skillUsed,
          status: summary.todaySession.status,
          totalDurationMin: Math.round(
            summary.todaySession.totalDurationSec / 60
          ),
        }
      : null,
    recommendation: summary.recommendation,
    overloadSuggestion: summary.overloadSuggestion,
    objectives: summary.objectives.slice(0, 5).map((item) => ({
      id: item.objective.id,
      title: item.objective.title,
      startDate: item.objective.startDate,
      targetDate: item.objective.targetDate,
      status: item.objective.status,
      pacing: item.pacing,
    })),
    recentBenchmarks: summary.recentBenchmarks.slice(0, 10).map((b) => ({
      recordedAt: b.recordedAt,
      category: b.category,
      exerciseName: b.exerciseName,
      metricValue: b.metricValue,
      reps: b.reps ?? null,
      rpe: b.rpe ?? null,
    })),
    trainerNotes14d,
    videoCount: summary.videoCount,
    enabledChannels: summary.channels
      .filter((c) => c.enabled)
      .slice(0, 20)
      .map((c) => c.channelName),
  };
}

export function evaluatePlateausSnapshot(
  db: PathFitDb,
  now: Date = new Date()
) {
  const todayEt = getEasternDateString(now);
  const state = ensureAppStateRow(db);
  const recentBenchmarks = db
    .select()
    .from(schema.benchmarks)
    .orderBy(desc(schema.benchmarks.recordedAt))
    .limit(50)
    .all();

  const sinceDate = addDaysToIsoDate(todayEt, -14);
  const recentLogs = db
    .select({
      source: schema.activityLogs.source,
      trainerNote: schema.activityLogs.trainerNote,
    })
    .from(schema.activityLogs)
    .where(gte(schema.activityLogs.localDate, sinceDate))
    .all();

  const notes = recentLogs
    .filter((l) => l.source !== "garmin" && Boolean(l.trainerNote))
    .map((l) => l.trainerNote as string);

  const overall = evaluateProgressiveOverload(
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
    decision: evaluateProgressiveOverload(
      items,
      state.lastOvernightHrv,
      state.baselineHrv,
      notes
    ),
  }));

  const activeObjectives = db
    .select()
    .from(schema.objectives)
    .where(eq(schema.objectives.status, "active"))
    .all();

  const krRows =
    activeObjectives.length > 0
      ? db
          .select()
          .from(schema.keyResults)
          .where(
            inArray(
              schema.keyResults.objectiveId,
              activeObjectives.map((o) => o.id)
            )
          )
          .all()
      : [];

  const okrPacing = activeObjectives.map((obj) => ({
    title: obj.title,
    ...computeOkrPacing(
      obj,
      krRows.filter((kr) => kr.objectiveId === obj.id),
      now
    ),
  }));

  return {
    todayEt,
    hrv: state.lastOvernightHrv,
    baselineHrv: state.baselineHrv,
    overall,
    perExercise,
    okrPacing,
    notesAnalyzed: notes.length,
  };
}

export type BuildProposalResult =
  | { ok: true; action: ProposedAction }
  | { ok: false; error: string };

function formatValidationError(err: z.ZodError): string {
  const first = err.issues[0];
  if (!first) {
    return "Proposal failed safety validation";
  }
  const field = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return truncateText(`${field}${first.message}`, 240);
}

function resolveSummary(
  explicit: string | undefined,
  fallback: string
): { ok: true; value: string } | { ok: false; error: string } {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (trimmed.length > 500) {
      return { ok: false, error: "summary: Too big: expected string to have <=500 characters" };
    }
    if (trimmed.length > 0) {
      return { ok: true, value: trimmed };
    }
  }
  return { ok: true, value: truncateText(fallback, 500) };
}

/**
 * Validates one of the 4 A-2 safety-gated operations and builds a complete
 * `ProposedAction` with `summary`, `before`, and `after` previews.
 * NEVER mutates any database table.
 */
export function buildProposedAction(
  db: PathFitDb,
  rawProposal: { type: string; summary?: string; payload: unknown },
  todayEt: string = getEasternDateString()
): BuildProposalResult {
  if (!rawProposal || typeof rawProposal !== "object") {
    return { ok: false, error: "Invalid proposal structure" };
  }
  if (rawProposal.summary !== undefined && typeof rawProposal.summary !== "string") {
    return { ok: false, error: "summary: Expected string" };
  }
  if (hasForbiddenKeys(rawProposal.payload)) {
    return { ok: false, error: "Forbidden key in proposal payload" };
  }

  let candidate: ProposedAction;

  switch (rawProposal.type) {
    case "update_athlete_profile": {
      const parsed = updateAthleteProfilePayloadSchema.safeParse(
        rawProposal.payload
      );
      if (!parsed.success) {
        return { ok: false, error: formatValidationError(parsed.error) };
      }
      const payload = parsed.data;
      const state = ensureAppStateRow(db);
      const existingProfile = state.athleteProfileJson ?? {};

      const mergedPreview: schema.AthleteProfile = {
        ...existingProfile,
        ...(payload.name !== undefined ? { name: payload.name } : {}),
        ...(payload.goalsSummary !== undefined
          ? { goalsSummary: payload.goalsSummary }
          : {}),
        ...(payload.preferredStartTimeEt !== undefined
          ? { preferredStartTimeEt: payload.preferredStartTimeEt }
          : {}),
        ...(payload.targetWeeklyIntensityMins !== undefined
          ? { targetWeeklyIntensityMins: payload.targetWeeklyIntensityMins }
          : {}),
        ...(payload.targetWeeklyStrengthCount !== undefined
          ? { targetWeeklyStrengthCount: payload.targetWeeklyStrengthCount }
          : {}),
        ...(payload.availableEquipment !== undefined
          ? { availableEquipment: payload.availableEquipment }
          : {}),
        ...(payload.injuriesOrNotes !== undefined
          ? { injuriesOrNotes: payload.injuriesOrNotes }
          : {}),
      };

      if (jsonByteLength(mergedPreview) > MAX_ATHLETE_PROFILE_BYTES) {
        return {
          ok: false,
          error: `Athlete profile exceeds ${MAX_ATHLETE_PROFILE_BYTES} bytes`,
        };
      }

      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      const changedKeys: string[] = [];

      const profileKeys = [
        "name",
        "goalsSummary",
        "preferredStartTimeEt",
        "targetWeeklyIntensityMins",
        "targetWeeklyStrengthCount",
        "availableEquipment",
        "injuriesOrNotes",
      ] as const;

      for (const key of profileKeys) {
        if (payload[key] !== undefined) {
          before[key] = existingProfile[key] ?? null;
          after[key] = payload[key];
          changedKeys.push(key);
        }
      }
      if (payload.rampModeEnabled !== undefined) {
        before.rampModeEnabled = Boolean(state.rampModeEnabled);
        after.rampModeEnabled = payload.rampModeEnabled;
        changedKeys.push("rampModeEnabled");
      }
      if (payload.baselineHrv !== undefined) {
        before.baselineHrv = state.baselineHrv ?? null;
        after.baselineHrv = payload.baselineHrv;
        changedKeys.push("baselineHrv");
      }

      const hasExisting = Object.values(before).some((v) => v !== null);
      const summaryResult = resolveSummary(
        rawProposal.summary,
        `Update athlete profile (${changedKeys.join(", ")})`
      );
      if (!summaryResult.ok) {
        return summaryResult;
      }

      candidate = {
        type: "update_athlete_profile",
        summary: summaryResult.value,
        before: hasExisting ? before : null,
        after,
        payload,
      };
      break;
    }

    case "save_baseline": {
      const baseObj =
        rawProposal.payload &&
        typeof rawProposal.payload === "object" &&
        !Array.isArray(rawProposal.payload)
          ? (rawProposal.payload as Record<string, unknown>)
          : null;
      const rawObj = baseObj
        ? {
            ...baseObj,
            capturedAt:
              baseObj.capturedAt === undefined ? todayEt : baseObj.capturedAt,
          }
        : rawProposal.payload;
      const parsed = saveBaselinePayloadSchema.safeParse(rawObj);
      if (!parsed.success) {
        return { ok: false, error: formatValidationError(parsed.error) };
      }
      const payload = parsed.data;
      const state = ensureAppStateRow(db);
      const latestBaseline = db
        .select()
        .from(schema.baselineSnapshots)
        .orderBy(desc(schema.baselineSnapshots.capturedAt))
        .limit(1)
        .get();

      const before: Record<string, unknown> | null = latestBaseline
        ? {
            capturedAt: latestBaseline.capturedAt,
            weightLbs: latestBaseline.weightLbs ?? null,
            vo2Max: latestBaseline.vo2Max ?? null,
            restingHr: latestBaseline.restingHr ?? null,
            avgWeeklyIntensityMins:
              latestBaseline.avgWeeklyIntensityMins ?? null,
            baselineHrv: state.baselineHrv ?? null,
          }
        : state.baselineHrv !== null
          ? { baselineHrv: state.baselineHrv }
          : null;

      const after: Record<string, unknown> = {
        capturedAt: payload.capturedAt,
        weightLbs: payload.weightLbs ?? null,
        vo2Max: payload.vo2Max ?? null,
        restingHr: payload.restingHr ?? null,
        avgWeeklyIntensityMins: payload.avgWeeklyIntensityMins ?? null,
        ...(payload.baselineHrv !== undefined
          ? { baselineHrv: payload.baselineHrv }
          : {}),
        ...(payload.benchmarksJson !== undefined
          ? {
              benchmarksJsonKeys: payload.benchmarksJson
                ? Object.keys(payload.benchmarksJson).slice(0, 20)
                : null,
            }
          : {}),
      };

      const summaryResult = resolveSummary(
        rawProposal.summary,
        `Save baseline snapshot for ${payload.capturedAt}`
      );
      if (!summaryResult.ok) {
        return summaryResult;
      }

      candidate = {
        type: "save_baseline",
        summary: summaryResult.value,
        before,
        after,
        payload,
      };
      break;
    }

    case "upsert_okr": {
      const baseObj =
        rawProposal.payload &&
        typeof rawProposal.payload === "object" &&
        !Array.isArray(rawProposal.payload)
          ? (rawProposal.payload as Record<string, unknown>)
          : null;
      const rawObj = baseObj
        ? {
            ...baseObj,
            startDate:
              baseObj.startDate === undefined ? todayEt : baseObj.startDate,
            status: baseObj.status === undefined ? "active" : baseObj.status,
            keyResults:
              baseObj.keyResults === undefined
                ? []
                : Array.isArray(baseObj.keyResults)
                  ? baseObj.keyResults.map((kr) =>
                      kr && typeof kr === "object" && !Array.isArray(kr)
                        ? {
                            ...(kr as Record<string, unknown>),
                            source:
                              (kr as Record<string, unknown>).source ===
                              undefined
                                ? "manual"
                                : (kr as Record<string, unknown>).source,
                            currentValue:
                              (kr as Record<string, unknown>).currentValue ===
                              undefined
                                ? (kr as Record<string, unknown>).baselineValue
                                : (kr as Record<string, unknown>).currentValue,
                          }
                        : kr
                    )
                  : baseObj.keyResults,
          }
        : rawProposal.payload;

      const parsed = upsertOkrPayloadSchema.safeParse(rawObj);
      if (!parsed.success) {
        return { ok: false, error: formatValidationError(parsed.error) };
      }
      const payload = parsed.data;
      const existingObj = payload.objectiveId
        ? db
            .select()
            .from(schema.objectives)
            .where(eq(schema.objectives.id, payload.objectiveId))
            .get()
        : undefined;
      const existingKrs = existingObj
        ? db
            .select()
            .from(schema.keyResults)
            .where(eq(schema.keyResults.objectiveId, existingObj.id))
            .all()
        : [];

      const before: Record<string, unknown> | null = existingObj
        ? {
            title: existingObj.title,
            startDate: existingObj.startDate,
            targetDate: existingObj.targetDate,
            status: existingObj.status,
            keyResultCount: existingKrs.length,
          }
        : null;

      const after: Record<string, unknown> = {
        title: payload.title,
        startDate: payload.startDate,
        targetDate: payload.targetDate,
        status: payload.status,
        keyResults: payload.keyResults.map((kr) => ({
          label: kr.label,
          baselineValue: kr.baselineValue,
          currentValue: kr.currentValue,
          targetValue: kr.targetValue,
          unit: kr.unit,
        })),
      };

      const verb = existingObj ? "Update" : "Create";
      const summaryResult = resolveSummary(
        rawProposal.summary,
        `${verb} objective "${payload.title}" (${payload.keyResults.length} KRs)`
      );
      if (!summaryResult.ok) {
        return summaryResult;
      }

      candidate = {
        type: "upsert_okr",
        summary: summaryResult.value,
        before,
        after,
        payload,
      };
      break;
    }

    case "log_benchmark": {
      const baseObj =
        rawProposal.payload &&
        typeof rawProposal.payload === "object" &&
        !Array.isArray(rawProposal.payload)
          ? (rawProposal.payload as Record<string, unknown>)
          : null;
      const rawObj = baseObj
        ? {
            ...baseObj,
            recordedAt:
              baseObj.recordedAt === undefined ? todayEt : baseObj.recordedAt,
            source: baseObj.source === undefined ? "chat" : baseObj.source,
          }
        : rawProposal.payload;
      const parsed = logBenchmarkPayloadSchema.safeParse(rawObj);
      if (!parsed.success) {
        return { ok: false, error: formatValidationError(parsed.error) };
      }
      const payload = parsed.data;
      const matchingRecent = db
        .select()
        .from(schema.benchmarks)
        .where(eq(schema.benchmarks.category, payload.category))
        .orderBy(desc(schema.benchmarks.recordedAt))
        .limit(50)
        .all()
        .find(
          (b) =>
            b.exerciseName.trim().toLowerCase() ===
            payload.exerciseName.trim().toLowerCase()
        );

      const linkedKr = payload.keyResultId
        ? db
            .select()
            .from(schema.keyResults)
            .where(eq(schema.keyResults.id, payload.keyResultId))
            .get()
        : undefined;

      const before: Record<string, unknown> | null =
        matchingRecent || linkedKr
          ? {
              ...(matchingRecent
                ? {
                    recordedAt: matchingRecent.recordedAt,
                    exerciseName: matchingRecent.exerciseName,
                    metricValue: matchingRecent.metricValue,
                    reps: matchingRecent.reps ?? null,
                    rpe: matchingRecent.rpe ?? null,
                  }
                : {}),
              ...(linkedKr
                ? { keyResultCurrentValue: linkedKr.currentValue }
                : {}),
            }
          : null;

      const after: Record<string, unknown> = {
        recordedAt: payload.recordedAt,
        category: payload.category,
        exerciseName: payload.exerciseName,
        metricValue: payload.metricValue,
        reps: payload.reps ?? null,
        rpe: payload.rpe ?? null,
        source: payload.source,
        ...(payload.keyResultId ? { keyResultId: payload.keyResultId } : {}),
      };

      const parts = [`${payload.exerciseName} ${payload.metricValue}`];
      if (payload.reps !== null && payload.reps !== undefined) {
        parts.push(`x ${payload.reps}`);
      }
      if (payload.rpe !== null && payload.rpe !== undefined) {
        parts.push(`@ RPE ${payload.rpe}`);
      }
      const summaryResult = resolveSummary(
        rawProposal.summary,
        `Log ${payload.category} benchmark: ${parts.join(" ")}`
      );
      if (!summaryResult.ok) {
        return summaryResult;
      }

      candidate = {
        type: "log_benchmark",
        summary: summaryResult.value,
        before,
        after,
        payload,
      };
      break;
    }

    default:
      return { ok: false, error: "Unsupported proposal type" };
  }

  const finalCheck = proposedActionSchema.safeParse(candidate);
  if (!finalCheck.success) {
    return { ok: false, error: formatValidationError(finalCheck.error) };
  }

  if (jsonByteLength(finalCheck.data) > MAX_PROPOSED_ACTION_STORAGE_BYTES) {
    return {
      ok: false,
      error: `Proposal exceeds ${MAX_PROPOSED_ACTION_STORAGE_BYTES}-byte storage cap`,
    };
  }

  return { ok: true, action: finalCheck.data };
}

/**
 * Implements all 9 original `benchmarks_db` operations with strict A-2 gating:
 * - Read ops (`get_context`, `evaluate_plateaus`) return sanitized snapshots.
 * - Safe daily ops (`log_activity`, `defer_to_evening`, `log_rest_day`) run directly.
 * - Safety/profile/OKR/baseline/benchmark writes (`update_athlete_profile`,
 *   `save_baseline`, `upsert_okr`, `log_benchmark`) return a validated
 *   `pendingProposal` and NEVER mutate DB tables until `applyConfirmedAction`.
 */
export async function executeBenchmarksDbOperation(
  db: PathFitDb,
  rawInput: unknown,
  now: Date = new Date()
) {
  if (hasForbiddenKeys(rawInput)) {
    return {
      ok: false as const,
      error: "Forbidden key in input",
    };
  }

  const parsed = benchmarksDbInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false as const,
      error: formatValidationError(parsed.error),
    };
  }

  const input = parsed.data;
  const todayEt = getEasternDateString(now);

  switch (input.action) {
    case "get_context": {
      const context = await buildCompactCoachContext(db, now);
      return { ok: true as const, action: input.action, context };
    }

    case "evaluate_plateaus": {
      return {
        ok: true as const,
        action: input.action,
        evaluation: evaluatePlateausSnapshot(db, now),
      };
    }

    case "defer_to_evening": {
      const result = await deferToEvening(db, input.dateEt ?? todayEt);
      return {
        ok: true as const,
        action: input.action,
        deferredToEveningDate: result.deferredToEveningDate,
        appState: result.appState,
      };
    }

    case "log_rest_day": {
      const result = await markRestDay(db, input.dateEt ?? todayEt);
      return {
        ok: true as const,
        action: input.action,
        restDayDate: result.restDayDate,
        appState: result.appState,
      };
    }

    case "log_activity": {
      const durationSec =
        input.durationSec ??
        (input.durationMin !== undefined
          ? Math.round(input.durationMin * 60)
          : null);

      if (input.sessionId) {
        const result = await completeSessionWithDebrief(db, input.sessionId, {
          rpe: input.rpe ?? null,
          trainerNote: input.trainerNote ?? null,
          durationSecOverride: durationSec,
          categoryOverride: input.category,
        });
        return {
          ok: true as const,
          action: input.action,
          alreadyCompleted: result.alreadyCompleted,
          sessionId: result.session.id,
          status: result.session.status,
          appState: result.appState,
        };
      }

      if (durationSec === null || durationSec <= 0) {
        return {
          ok: false as const,
          error: "Provide durationMin/durationSec (> 0) or sessionId",
        };
      }

      const result = await logManualActivity(db, {
        localDate: input.localDate ?? todayEt,
        category: input.category,
        durationSec,
        rpe: input.rpe ?? null,
        trainerNote: input.trainerNote ?? null,
        startedAt: input.startedAt ?? null,
      });
      return {
        ok: true as const,
        action: input.action,
        activityLog: result.log,
        appState: result.appState,
      };
    }

    case "update_athlete_profile":
    case "save_baseline":
    case "upsert_okr":
    case "log_benchmark": {
      const { action, ...payload } = input;
      const proposal = buildProposedAction(
        db,
        { type: action, payload },
        todayEt
      );
      if (!proposal.ok) {
        return { ok: false as const, error: proposal.error };
      }
      return {
        ok: true as const,
        action,
        requiresConfirmation: true as const,
        pendingProposal: proposal.action,
      };
    }
  }
}

export type ApplyConfirmedActionResult =
  | {
      ok: true;
      message: SerializedChatMessage;
      dashboardUpdated: boolean;
      rawAppState?: typeof schema.appState.$inferSelect;
    }
  | { ok: false; status: 400 | 404 | 409; error: string };

class ConfirmRollbackError extends Error {
  constructor(
    readonly result: Extract<ApplyConfirmedActionResult, { ok: false }>
  ) {
    super(result.error);
  }
}

/**
 * Applies or rejects a previously quarantined A-2 `proposedAction` inside a
 * single synchronous SQLite transaction.
 * - Re-validates the stored payload with Zod before applying any write.
 * - Rejects missing messages (404) and already-resolved proposals (409).
 */
export function applyConfirmedAction(
  db: PathFitDb,
  messageId: string,
  decision: "confirm" | "reject"
): ApplyConfirmedActionResult {
  if (!messageId || !SAFE_RECORD_ID_RE.test(messageId)) {
    return { ok: false, status: 400, error: "Invalid messageId" };
  }

  try {
    return db.transaction((tx): ApplyConfirmedActionResult => {
      const row = tx
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, messageId))
        .get();

      if (!row) {
        return { ok: false, status: 404, error: "Message not found" };
      }

      if (
        row.role !== "assistant" ||
        !row.proposedActionJson ||
        row.actionStatus !== "pending"
      ) {
        return {
          ok: false,
          status: 409,
          error: "Proposal is not pending confirmation",
        };
      }

      if (decision === "reject") {
        const updated = tx
          .update(schema.chatMessages)
          .set({ actionStatus: "rejected" })
          .where(
            and(
              eq(schema.chatMessages.id, messageId),
              eq(schema.chatMessages.actionStatus, "pending")
            )
          )
          .returning()
          .get();

        if (!updated) {
          return {
            ok: false,
            status: 409,
            error: "Proposal was already resolved",
          };
        }

        return {
          ok: true,
          message: serializeChatMessage(updated),
          dashboardUpdated: false,
        };
      }

      const parsed = proposedActionSchema.safeParse(row.proposedActionJson);
      if (!parsed.success) {
        return {
          ok: false,
          status: 400,
          error: "Stored proposal failed validation",
        };
      }

      const updatedMsg = tx
        .update(schema.chatMessages)
        .set({ actionStatus: "confirmed" })
        .where(
          and(
            eq(schema.chatMessages.id, messageId),
            eq(schema.chatMessages.actionStatus, "pending")
          )
        )
        .returning()
        .get();

      if (!updatedMsg) {
        return {
          ok: false,
          status: 409,
          error: "Proposal was already resolved",
        };
      }

      const action = parsed.data;
      const txDb = tx as unknown as PathFitDb;

      switch (action.type) {
        case "update_athlete_profile": {
          const state = ensureAppStateRow(txDb);
          const existingProfile = state.athleteProfileJson ?? {};
          const p = action.payload;

          const mergedProfile: schema.AthleteProfile = {
            ...existingProfile,
            ...(p.name !== undefined ? { name: p.name } : {}),
            ...(p.goalsSummary !== undefined
              ? { goalsSummary: p.goalsSummary }
              : {}),
            ...(p.preferredStartTimeEt !== undefined
              ? { preferredStartTimeEt: p.preferredStartTimeEt }
              : {}),
            ...(p.targetWeeklyIntensityMins !== undefined
              ? { targetWeeklyIntensityMins: p.targetWeeklyIntensityMins }
              : {}),
            ...(p.targetWeeklyStrengthCount !== undefined
              ? { targetWeeklyStrengthCount: p.targetWeeklyStrengthCount }
              : {}),
            ...(p.availableEquipment !== undefined
              ? { availableEquipment: p.availableEquipment }
              : {}),
            ...(p.injuriesOrNotes !== undefined
              ? { injuriesOrNotes: p.injuriesOrNotes }
              : {}),
          };

          if (jsonByteLength(mergedProfile) > MAX_ATHLETE_PROFILE_BYTES) {
            throw new ConfirmRollbackError({
              ok: false,
              status: 400,
              error: "Updated athlete profile exceeds storage cap",
            });
          }

          tx.update(schema.appState)
            .set({
              athleteProfileJson: mergedProfile,
              ...(p.rampModeEnabled !== undefined
                ? { rampModeEnabled: p.rampModeEnabled }
                : {}),
              ...(p.baselineHrv !== undefined
                ? { baselineHrv: p.baselineHrv }
                : {}),
            })
            .where(eq(schema.appState.id, 1))
            .run();
          break;
        }

        case "save_baseline": {
          ensureAppStateRow(txDb);
          const p = action.payload;
          tx.insert(schema.baselineSnapshots)
            .values({
              id: `base-${randomUUID()}`,
              capturedAt: p.capturedAt,
              weightLbs: p.weightLbs ?? null,
              vo2Max: p.vo2Max ?? null,
              restingHr: p.restingHr ?? null,
              avgWeeklyIntensityMins: p.avgWeeklyIntensityMins ?? null,
              benchmarksJson: p.benchmarksJson ?? null,
            })
            .run();

          if (p.baselineHrv !== undefined && p.baselineHrv !== null) {
            tx.update(schema.appState)
              .set({ baselineHrv: p.baselineHrv })
              .where(eq(schema.appState.id, 1))
              .run();
          }
          break;
        }

        case "upsert_okr": {
          const p = action.payload;
          const objectiveId = p.objectiveId ?? `obj-${randomUUID()}`;
          const existingObj = tx
            .select({ id: schema.objectives.id })
            .from(schema.objectives)
            .where(eq(schema.objectives.id, objectiveId))
            .get();

          if (existingObj) {
            tx.update(schema.objectives)
              .set({
                title: p.title,
                startDate: p.startDate,
                targetDate: p.targetDate,
                status: p.status,
              })
              .where(eq(schema.objectives.id, objectiveId))
              .run();
          } else {
            tx.insert(schema.objectives)
              .values({
                id: objectiveId,
                title: p.title,
                startDate: p.startDate,
                targetDate: p.targetDate,
                status: p.status,
              })
              .run();
          }

          for (const kr of p.keyResults) {
            const krId = kr.id ?? `kr-${randomUUID()}`;
            const existingKr = tx
              .select({ id: schema.keyResults.id })
              .from(schema.keyResults)
              .where(eq(schema.keyResults.id, krId))
              .get();

            if (existingKr) {
              tx.update(schema.keyResults)
                .set({
                  objectiveId,
                  metricType: kr.metricType,
                  label: kr.label,
                  baselineValue: kr.baselineValue,
                  currentValue: kr.currentValue,
                  targetValue: kr.targetValue,
                  unit: kr.unit,
                  source: kr.source,
                })
                .where(eq(schema.keyResults.id, krId))
                .run();
            } else {
              tx.insert(schema.keyResults)
                .values({
                  id: krId,
                  objectiveId,
                  metricType: kr.metricType,
                  label: kr.label,
                  baselineValue: kr.baselineValue,
                  currentValue: kr.currentValue,
                  targetValue: kr.targetValue,
                  unit: kr.unit,
                  source: kr.source,
                })
                .run();
            }
          }
          break;
        }

        case "log_benchmark": {
          const p = action.payload;
          tx.insert(schema.benchmarks)
            .values({
              id: `bench-${randomUUID()}`,
              recordedAt: p.recordedAt,
              category: p.category,
              exerciseName: p.exerciseName.trim(),
              metricValue: p.metricValue,
              reps: p.reps ?? null,
              rpe: p.rpe ?? null,
              source: p.source,
            })
            .run();

          if (p.keyResultId) {
            const existingKr = tx
              .select({ id: schema.keyResults.id })
              .from(schema.keyResults)
              .where(eq(schema.keyResults.id, p.keyResultId))
              .get();
            if (existingKr) {
              tx.update(schema.keyResults)
                .set({ currentValue: p.metricValue })
                .where(eq(schema.keyResults.id, p.keyResultId))
                .run();
            }
          }
          break;
        }
      }

      const updatedAppState = ensureAppStateRow(txDb);
      return {
        ok: true,
        message: serializeChatMessage(updatedMsg),
        dashboardUpdated: true,
        rawAppState: updatedAppState,
      };
    });
  } catch (err) {
    if (err instanceof ConfirmRollbackError) {
      return err.result;
    }
    throw err;
  }
}

type DetectedIntent =
  | { kind: "proposal"; proposal: BuildProposalResult }
  | { kind: "defer" }
  | { kind: "rest_day" }
  | {
      kind: "create_session";
      bucket?: Exclude<VideoBucket, "warmup" | "cooldown">;
      durationMin?: number;
    }
  | { kind: "onboarding" }
  | { kind: "none" };

const SKILL_BY_BUCKET: Record<
  Exclude<VideoBucket, "warmup" | "cooldown">,
  SkillName
> = {
  strength: "morning-strength",
  cardio: "morning-cardio",
  mobility: "mobility-recovery",
  core: "core-stability",
  streak_saver: "streak-saver",
};

function detectProfileFieldsFromMessage(
  message: string
): Record<string, unknown> | null {
  const fields: Record<string, unknown> = {};

  const baselineHrvMatch =
    /(?:(?:set|update|change|log)\s+(?:my\s+)?baseline[\s_-]?hrv\s+(?:to|=|:)\s*|baseline[\s_-]?hrv\s*[:=]\s*)(-?\d+(?:\.\d+)?)/i.exec(
      message
    );
  if (baselineHrvMatch) {
    fields.baselineHrv = Number(baselineHrvMatch[1]);
  }

  const intensityMatch =
    /(?:(?:set|update|change)\s+(?:my\s+)?(?:target\s+)?weekly\s+intensity(?:\s+min(?:s|utes)?)?\s+(?:to|=|:)\s*|targetWeeklyIntensityMins\s*[:=]\s*)(-?\d+)/i.exec(
      message
    );
  if (intensityMatch) {
    fields.targetWeeklyIntensityMins = Number(intensityMatch[1]);
  }

  const strengthTargetMatch =
    /(?:(?:set|update|change)\s+(?:my\s+)?(?:target\s+)?weekly\s+strength(?:\s+count|\s+sessions?)?\s+(?:to|=|:)\s*|targetWeeklyStrengthCount\s*[:=]\s*)(-?\d+)/i.exec(
      message
    );
  if (strengthTargetMatch) {
    fields.targetWeeklyStrengthCount = Number(strengthTargetMatch[1]);
  }

  if (
    /(?:clear|remove|delete|reset|wipe)\s+(?:my\s+)?(?:injuries(?:\s+or\s+notes)?|injuriesOrNotes|injury\s+notes?)/i.test(
      message
    )
  ) {
    fields.injuriesOrNotes = "";
  } else {
    const injurySetMatch =
      /(?:set|update|change)\s+(?:my\s+)?(?:injuries(?:\s+or\s+notes)?|injuriesOrNotes|injury\s+notes?)\s+(?:to|=|:)\s*([^\n;]+)/i.exec(
        message
      );
    if (injurySetMatch) {
      fields.injuriesOrNotes = injurySetMatch[1].trim();
    }
  }

  if (
    /(?:disable|turn\s+off)\s+(?:the\s+)?(?:2-week\s+|wake-up\s+)?ramp(?:\s+mode)?/i.test(
      message
    )
  ) {
    fields.rampModeEnabled = false;
  } else if (
    /(?:enable|turn\s+on)\s+(?:the\s+)?(?:2-week\s+|wake-up\s+)?ramp(?:\s+mode)?/i.test(
      message
    )
  ) {
    fields.rampModeEnabled = true;
  }

  const startTimeMatch =
    /(?:set|update|change)\s+(?:my\s+)?(?:preferred\s+)?start\s+time\s+(?:to|=|:)\s*([0-9]{1,2}:[0-9]{2}(?:\s*(?:AM|PM))?(?:\s*ET)?)/i.exec(
      message
    );
  if (startTimeMatch) {
    fields.preferredStartTimeEt = startTimeMatch[1].trim();
  }

  const equipMatch =
    /(?:set|update)\s+(?:my\s+)?equipment\s+(?:to|=|:)\s*([^\n;]+)/i.exec(
      message
    );
  if (equipMatch) {
    fields.availableEquipment = equipMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const goalsMatch =
    /(?:set|update)\s+(?:my\s+)?goals?(?:\s+summary)?\s+(?:to|=|:)\s*([^\n;]+)/i.exec(
      message
    );
  if (goalsMatch) {
    fields.goalsSummary = goalsMatch[1].trim();
  }

  const nameMatch =
    /(?:set|update)\s+(?:my\s+)?name\s+(?:to|=|:)\s*([^\n;]+)/i.exec(message);
  if (nameMatch) {
    fields.name = nameMatch[1].trim();
  }

  return Object.keys(fields).length > 0 ? fields : null;
}

function detectIntentFromMessage(
  db: PathFitDb,
  message: string,
  todayEt: string
): DetectedIntent {
  const trimmed = message.trim();
  const lower = trimmed.toLowerCase();

  // 1. A-2 safety-gated proposals ALWAYS take priority over daily actions.
  if (/(?:save|record|log)\s+(?:my\s+)?baseline\b/i.test(trimmed)) {
    const payload: Record<string, unknown> = { capturedAt: todayEt };
    const weight = /weight\s*[:=]?\s*(-?\d+(?:\.\d+)?)/i.exec(trimmed);
    const vo2 = /vo2(?:\s*max)?\s*[:=]?\s*(-?\d+(?:\.\d+)?)/i.exec(trimmed);
    const rhr = /(?:resting\s*hr|rhr)\s*[:=]?\s*(-?\d+)/i.exec(trimmed);
    const who = /(?:intensity|who)\s*[:=]?\s*(-?\d+)/i.exec(trimmed);
    const hrv = /baseline[\s_-]?hrv\s*[:=]?\s*(-?\d+(?:\.\d+)?)/i.exec(trimmed);
    if (weight) payload.weightLbs = Number(weight[1]);
    if (vo2) payload.vo2Max = Number(vo2[1]);
    if (rhr) payload.restingHr = Number(rhr[1]);
    if (who) payload.avgWeeklyIntensityMins = Number(who[1]);
    if (hrv) payload.baselineHrv = Number(hrv[1]);
    return {
      kind: "proposal",
      proposal: buildProposedAction(db, { type: "save_baseline", payload }, todayEt),
    };
  }

  const profileFields = detectProfileFieldsFromMessage(trimmed);
  if (profileFields) {
    return {
      kind: "proposal",
      proposal: buildProposedAction(
        db,
        { type: "update_athlete_profile", payload: profileFields },
        todayEt
      ),
    };
  }

  if (/(?:log|record)\s+(?:a\s+)?benchmark\b/i.test(trimmed)) {
    const benchMatch =
      /(?:log|record)\s+(?:a\s+)?benchmark[:\s]+([A-Za-z][A-Za-z0-9\s-]{1,60}?)\s+(-?\d+(?:\.\d+)?)\s*(?:lbs?|kg|min|sec|s)?(?:\s*[x×]\s*(-?\d+)\s*(?:reps?)?)?(?:\s*(?:@|rpe)\s*(?:rpe\s*)?(-?\d+))?/i.exec(
        trimmed
      );
    if (benchMatch) {
      const category = lower.includes("cardio")
        ? "cardio"
        : lower.includes("bodyweight")
          ? "bodyweight"
          : "strength";
      const payload: Record<string, unknown> = {
        recordedAt: todayEt,
        category,
        exerciseName: benchMatch[1].trim(),
        metricValue: Number(benchMatch[2]),
        source: "chat",
      };
      if (benchMatch[3] !== undefined) {
        payload.reps = Number(benchMatch[3]);
      }
      if (benchMatch[4] !== undefined) {
        payload.rpe = Number(benchMatch[4]);
      }
      return {
        kind: "proposal",
        proposal: buildProposedAction(
          db,
          { type: "log_benchmark", payload },
          todayEt
        ),
      };
    }
  }

  if (/(?:create|set|add|update)\s+(?:my\s+|a\s+|an\s+)?(?:quarterly\s+)?(?:okr|objective)\b/i.test(trimmed)) {
    const titleMatch =
      /(?:okr|objective)\s*[:=-]?\s*([^,\n;]+)/i.exec(trimmed);
    const startMatch = /start(?:Date)?\s*[:=]?\s*(\d{4}-\d{2}-\d{2})/i.exec(trimmed);
    const targetMatch = /target(?:Date)?\s*[:=]?\s*(\d{4}-\d{2}-\d{2})/i.exec(trimmed);
    const title = titleMatch ? titleMatch[1].trim() : "12-week consistency & strength";
    const startDate = startMatch ? startMatch[1] : todayEt;
    const targetDate = targetMatch
      ? targetMatch[1]
      : addDaysToIsoDate(todayEt, 84);
    const payload = {
      title: truncateText(title || "12-week consistency & strength", 200),
      startDate,
      targetDate,
      status: "active" as const,
      keyResults: [
        {
          metricType: "who_minutes" as const,
          label: "Weekly WHO intensity minutes",
          baselineValue: 0,
          currentValue: 0,
          targetValue: 150,
          unit: "mins/wk",
          source: "garmin" as const,
        },
        {
          metricType: "streak_days" as const,
          label: "Active morning streak",
          baselineValue: 0,
          currentValue: 0,
          targetValue: 30,
          unit: "days",
          source: "manual" as const,
        },
      ],
    };
    return {
      kind: "proposal",
      proposal: buildProposedAction(
        db,
        { type: "upsert_okr", payload },
        todayEt
      ),
    };
  }

  // 2. Safe reversible daily intents.
  if (
    /\b(?:rest\s+day|taking\s+a\s+rest|need\s+a\s+rest\s+day|sick\s+day|illness\s+day)\b/i.test(
      trimmed
    )
  ) {
    return { kind: "rest_day" };
  }

  if (
    /\b(?:tonight|after\s+work|defer|push\s+to\s+evening|move\s+to\s+evening)\b/i.test(
      trimmed
    )
  ) {
    return { kind: "defer" };
  }

  // 3. Explicit workout session creation intent.
  if (
    /\b(?:start|create|build|generate|make|give\s+me|swap)\b.*\b(?:workout|session|routine|circuit)\b/i.test(
      trimmed
    ) ||
    /\b(?:streak[\s-]?saver)\b/i.test(trimmed)
  ) {
    let bucket: Exclude<VideoBucket, "warmup" | "cooldown"> | undefined;
    if (/\b(?:streak[\s-]?saver|10[\s-]?min)\b/i.test(trimmed)) {
      bucket = "streak_saver";
    } else if (/\b(?:strength|weights|lifting)\b/i.test(trimmed)) {
      bucket = "strength";
    } else if (/\b(?:cardio|hiit|zone\s*2|conditioning)\b/i.test(trimmed)) {
      bucket = "cardio";
    } else if (/\b(?:mobility|recovery|stretch)\b/i.test(trimmed)) {
      bucket = "mobility";
    } else if (/\b(?:core|abs|trunk|plank)\b/i.test(trimmed)) {
      bucket = "core";
    }
    const durMatch = /\b(\d{1,2})\s*(?:min|minute|minutes)\b/i.exec(trimmed);
    const durationMin = durMatch
      ? Math.max(5, Math.min(60, Number.parseInt(durMatch[1], 10)))
      : undefined;
    return { kind: "create_session", bucket, durationMin };
  }

  // 4. Day-0 onboarding / OKR intake intent.
  if (/\b(?:onboard|onboarding|day[\s-]?0|set\s+up|setup)\b/i.test(trimmed)) {
    return { kind: "onboarding" };
  }

  return { kind: "none" };
}

export interface CoachChatTurnResult {
  conversationId: string;
  userMessage: SerializedChatMessage;
  assistantMessage: SerializedChatMessage;
  createdSession: { id: string; url: string } | null;
  dashboardUpdated: boolean;
}

const llmEnvelopeSchema = z.object({
  reply: z.string().trim().min(1).max(MAX_CHAT_MESSAGE_CHARS),
  proposedAction: z
    .object({
      type: z.string(),
      summary: z.string().optional(),
      payload: z.unknown(),
    })
    .nullable()
    .optional(),
});

function parseLlmEnvelope(rawText: string): {
  reply: string;
  rawProposal: { type: string; summary?: string; payload: unknown } | null;
} {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const json: unknown = JSON.parse(trimmed);
      const parsed = llmEnvelopeSchema.safeParse(json);
      if (parsed.success) {
        return {
          reply: parsed.data.reply,
          rawProposal: parsed.data.proposedAction ?? null,
        };
      }
    } catch {
      // Fall back to treating raw text as plain Stoic reply.
    }
  }
  return {
    reply: truncateText(trimmed, MAX_CHAT_MESSAGE_CHARS),
    rawProposal: null,
  };
}

/**
 * Orchestrates one owner chat turn:
 * 1. Builds compact sanitized coaching context.
 * 2. Detects A-2 gated proposals and safe reversible daily intents deterministically.
 * 3. Calls local loopback-only Ollama (zero tools) when enabled; falls back calmly otherwise.
 * 4. Quarantines any valid A-2 proposal as `pending` (NEVER mutates protected tables directly).
 * 5. Persists user + assistant rows in `chat_messages`.
 */
export async function handleCoachChatTurn(
  db: PathFitDb,
  input: { conversationId?: string; message: string },
  now: Date = new Date()
): Promise<CoachChatTurnResult> {
  const conversationId = input.conversationId ?? `conv-${randomUUID()}`;
  const cleanMessage = truncateText(input.message, MAX_CHAT_MESSAGE_CHARS);
  const todayEt = getEasternDateString(now);

  // Load bounded prior conversation turns before inserting the new user message.
  const priorRows = db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.conversationId, conversationId))
    .orderBy(desc(schema.chatMessages.createdAt))
    .limit(12)
    .all()
    .reverse();

  const userRow = db
    .insert(schema.chatMessages)
    .values({
      id: `msg-${randomUUID()}`,
      conversationId,
      role: "user",
      content: cleanMessage,
      proposedActionJson: null,
      actionStatus: "none",
      createdAt: now,
    })
    .returning()
    .get();

  const context = await buildCompactCoachContext(db, now);
  const intent = detectIntentFromMessage(db, cleanMessage, todayEt);

  let pendingProposal: ProposedAction | null = null;
  let rejectedProposalReason: string | null = null;
  let createdSession: { id: string; url: string } | null = null;
  let dashboardUpdated = false;
  let deterministicActionNote: string | null = null;

  if (intent.kind === "proposal") {
    if (intent.proposal.ok) {
      pendingProposal = intent.proposal.action;
      deterministicActionNote = `Proposal ready for your review: ${pendingProposal.summary}. Nothing has been changed yet — click Confirm to apply or Reject to discard.`;
    } else {
      rejectedProposalReason = intent.proposal.error;
      deterministicActionNote = `That update was not saved because it failed safety validation (${rejectedProposalReason}).`;
    }
  } else if (intent.kind === "rest_day") {
    await markRestDay(db, todayEt);
    dashboardUpdated = true;
    deterministicActionNote = `Rest day recorded for ${todayEt}. Recovery is discipline — zero guilt, resume steady tomorrow.`;
  } else if (intent.kind === "defer") {
    const alreadyDone = context.todaySession?.status === "completed";
    await deferToEvening(db, todayEt);
    dashboardUpdated = true;
    deterministicActionNote = alreadyDone
      ? `Today's session is already completed, so it was not downgraded. Steady work.`
      : `Deferred to tonight's evening window (5:45 PM check-in) for ${todayEt}. No guilt for shifting the clock.`;
  } else if (intent.kind === "create_session") {
    const rampActive =
      context.rampModeEnabled && context.rampCompletedMornings < 7;
    const requestedBucket = intent.bucket ?? context.recommendation.bucket;
    const effectiveBucket: Exclude<VideoBucket, "warmup" | "cooldown"> =
      context.recommendation.downgradedForRecovery &&
      requestedBucket !== "mobility" &&
      requestedBucket !== "streak_saver"
        ? "mobility"
        : requestedBucket;
    const skillUsed = SKILL_BY_BUCKET[effectiveBucket];
    const targetDurationMin = rampActive
      ? Math.min(intent.durationMin ?? 10, 10)
      : (intent.durationMin ??
          (effectiveBucket === "streak_saver" ? 10 : context.recommendation.maxDurationMin));

    const allVideos = listEnabledChannelVideos(db);
    const picked = selectFreshVideosForSession(allVideos, {
      bucket: effectiveBucket,
      difficultyTier:
        effectiveBucket === "mobility" || effectiveBucket === "streak_saver"
          ? 1
          : 2,
      targetDurationSec: targetDurationMin * 60,
      now,
      excludeDays: 21,
    });

    const session = await createWorkoutSession(db, {
      scheduledDate: todayEt,
      slot: "chat",
      skillUsed,
      warmupVideoId: picked.warmup?.id ?? null,
      mainVideoIds: picked.main.map((v) => v.id),
      cooldownVideoId: picked.cooldown?.id ?? null,
      status: "pending",
    });

    createdSession = { id: session.id, url: `/s/${session.id}` };
    dashboardUpdated = true;

    const downgradeCue =
      effectiveBucket !== requestedBucket
        ? ` Adjusted to mobility-recovery because ${context.recommendation.reason.toLowerCase()}`
        : "";
    deterministicActionNote = `Built a ${skillUsed} session (${Math.round(session.totalDurationSec / 60)} min). Open ${createdSession.url} when ready.${downgradeCue}`;
  }

  // Ask local loopback-only Ollama for optional Stoic phrasing (zero tools sent).
  const mode =
    intent.kind === "onboarding" || (!context.hasBaseline && context.objectives.length === 0)
      ? "onboarding"
      : "chat";
  const systemPrompt = `${buildCoachSystemPrompt(mode)}\n\n## Current Sanitized Context\n${JSON.stringify(context)}`;
  const history = [
    ...priorRows.map((row) => ({
      role: row.role,
      content: truncateText(row.content, 1000),
    })),
    { role: "user" as const, content: cleanMessage },
  ];

  const llmResult = await generateCoachReply({
    systemPrompt,
    messages: history,
    format: "json",
  });

  let assistantContent: string;
  if (llmResult.ok) {
    const parsed = parseLlmEnvelope(llmResult.text);
    assistantContent = parsed.reply;

    // Only accept a structured proposal from Ollama if we did not already handle
    // a deterministic intent (and still strictly validate + quarantine as pending).
    if (!pendingProposal && !rejectedProposalReason && intent.kind === "none" && parsed.rawProposal) {
      const checked = buildProposedAction(db, parsed.rawProposal, todayEt);
      if (checked.ok) {
        pendingProposal = checked.action;
      } else {
        rejectedProposalReason = checked.error;
        assistantContent = truncateText(
          `${assistantContent}\n\nNote: A proposed update was blocked by safety validation (${checked.error}).`,
          MAX_CHAT_MESSAGE_CHARS
        );
      }
    }

    if (deterministicActionNote) {
      assistantContent = truncateText(
        `${deterministicActionNote}\n\n${assistantContent}`,
        MAX_CHAT_MESSAGE_CHARS
      );
    }
  } else {
    assistantContent =
      deterministicActionNote ?? buildDeterministicCoachReply(context, cleanMessage);
  }

  // Guard against accidental injection of a pending proposal alongside a rejected user proposal.
  if (rejectedProposalReason && !pendingProposal) {
    pendingProposal = null;
  }

  const assistantCreatedAt = new Date(now.getTime() + 1);
  const assistantRow = db
    .insert(schema.chatMessages)
    .values({
      id: `msg-${randomUUID()}`,
      conversationId,
      role: "assistant",
      content: truncateText(assistantContent, MAX_CHAT_MESSAGE_CHARS),
      proposedActionJson: pendingProposal
        ? (pendingProposal as unknown as Record<string, unknown>)
        : null,
      actionStatus: pendingProposal ? "pending" : "none",
      createdAt: assistantCreatedAt,
    })
    .returning()
    .get();

  return {
    conversationId,
    userMessage: serializeChatMessage(userRow),
    assistantMessage: serializeChatMessage(assistantRow),
    createdSession,
    dashboardUpdated,
  };
}
