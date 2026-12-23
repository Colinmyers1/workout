import type {
  MorningModalityDecision,
  OkrPacingResult,
  ProgressiveOverloadDecision,
  VideoBucket,
} from "../../../../lib/coaching-rules";

export type {
  VideoBucket,
  MorningModalityDecision,
  OkrPacingResult,
  ProgressiveOverloadDecision,
};

export interface SerializedAthleteProfile {
  name?: string;
  goalsSummary?: string;
  preferredStartTimeEt?: string;
  targetWeeklyIntensityMins?: number;
  targetWeeklyStrengthCount?: number;
  availableEquipment?: string[];
  injuriesOrNotes?: string;
}

export interface SerializedAppState {
  id: number;
  rampModeEnabled: boolean;
  rampCompletedMornings: number;
  deferredToEveningDate: string | null;
  restDayDate: string | null;
  currentStreak: number;
  longestStreak: number;
  streakFreezes: number;
  lastActiveDate: string | null;
  weeklyIntensityMins: number;
  weeklyStrengthCount: number;
  garminStatus: "connected" | "needs_reauth" | "unconfigured";
  garminNeedsReauthAlertedAt: string | null;
  garminKeyExpiresAt: string | null;
  garminKeyExpiryAlertedDate: string | null;
  lastGarminSyncAt: string | null;
  lastOvernightSleepHours: number | null;
  lastOvernightHrv: number | null;
  baselineHrv: number | null;
  athleteProfileJson: SerializedAthleteProfile | null;
}

export interface SerializedVideo {
  id: string;
  youtubeId: string;
  channelName: string;
  title: string;
  bucket: VideoBucket;
  difficultyTier: number;
  durationSec: number;
  lastPlayedAt: string | null;
}

export interface SerializedSession {
  id: string;
  scheduledDate: string;
  slot?: "morning" | "evening" | "last_call" | "manual" | "chat" | null;
  skillUsed: string;
  warmupVideoId: string | null;
  mainVideoIdsJson: string[];
  cooldownVideoId: string | null;
  status: "pending" | "completed" | "skipped" | "deferred_evening";
  completedAt: string | null;
  createdAt: string;
  warmupVideo: SerializedVideo | null;
  mainVideos: SerializedVideo[];
  cooldownVideo: SerializedVideo | null;
  totalDurationSec: number;
}

export interface SerializedObjective {
  id: string;
  title: string;
  startDate: string;
  targetDate: string;
  status: "active" | "achieved" | "archived";
}

export interface SerializedKeyResult {
  id: string;
  objectiveId: string;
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
}

export interface SerializedActivityLog {
  id: string;
  localDate: string;
  startedAt: string | null;
  source: "youtube" | "garmin" | "manual";
  category: "strength" | "cardio" | "mobility" | "other";
  durationSec: number;
  rpe: number | null;
  sessionId: string | null;
  garminActivityId: string | null;
  avgHr: number | null;
  calories: number | null;
  trainerNote: string | null;
}

export interface SerializedBenchmark {
  id: string;
  recordedAt: string;
  category: "strength" | "cardio" | "bodyweight";
  exerciseName: string;
  metricValue: number;
  reps: number | null;
  rpe: number | null;
  source: "garmin" | "chat" | "player";
}

export interface SerializedBaseline {
  id: string;
  capturedAt: string;
  weightLbs: number | null;
  vo2Max: number | null;
  restingHr: number | null;
  avgWeeklyIntensityMins: number | null;
  benchmarksJson: Record<string, unknown> | null;
}

export interface SerializedChannel {
  id: string;
  channelId: string;
  channelName: string;
  defaultBucket: VideoBucket;
  enabled: boolean;
  lastRefreshedAt: string | null;
}

export interface SerializedDashboardSummary {
  todayEt: string;
  appState: SerializedAppState;
  garminSyncStale: boolean;
  baseline: SerializedBaseline | null;
  todaySession: SerializedSession | null;
  recommendation: MorningModalityDecision;
  overloadSuggestion: ProgressiveOverloadDecision;
  objectives: Array<{
    objective: SerializedObjective;
    keyResults: SerializedKeyResult[];
    pacing: OkrPacingResult;
  }>;
  recentLogs: SerializedActivityLog[];
  heatmapLogs: SerializedActivityLog[];
  recentBenchmarks: SerializedBenchmark[];
  channels: SerializedChannel[];
  videoCount: number;
}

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

export interface PushStatus {
  enabled: boolean;
  configured: boolean;
  publicKey: string | null;
  subscribedCount: number;
}
