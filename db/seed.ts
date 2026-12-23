import { ensureAppStateRow, type PathFitDb } from "./index";
import { appState, videos, youtubeChannels } from "./schema";

export type SeedChannel = typeof youtubeChannels.$inferInsert;
export type SeedVideo = typeof videos.$inferInsert;

export const SEED_CHANNELS: SeedChannel[] = [
  {
    id: "ch-caroline-girvan",
    channelId: "UCpis3RcTw6t47XO0R_KY4WQ",
    channelName: "Caroline Girvan",
    defaultBucket: "strength",
    enabled: true,
  },
  {
    id: "ch-juice-and-toya",
    channelId: "UCwrXi5ZknKThspJc-Gai04g",
    channelName: "Juice & Toya",
    defaultBucket: "cardio",
    enabled: true,
  },
  {
    id: "ch-heather-robertson",
    channelId: "UCOpsZxrmeDARilha1uq4slA",
    channelName: "Heather Robertson",
    defaultBucket: "strength",
    enabled: true,
  },
  {
    id: "ch-tom-merrick",
    channelId: "UCU0DZhN-8KFLYO6beSaYljg",
    channelName: "Tom Merrick",
    defaultBucket: "mobility",
    enabled: true,
  },
  {
    id: "ch-fitnessblender",
    channelId: "UCiP6wD_tYlYLYh3agzbByWQ",
    channelName: "FitnessBlender",
    defaultBucket: "warmup",
    enabled: true,
  },
  {
    id: "ch-danielpt",
    channelId: "UCE3qIUaYYSQfgZZZlFIenZw",
    channelName: "DanielPT",
    defaultBucket: "cardio",
    enabled: true,
  },
];

export const SEED_VIDEOS: SeedVideo[] = [
  // Warmup (3)
  {
    id: "vid-wu-cg-5m",
    youtubeId: "c0VxUFHdYzs",
    channelName: "Caroline Girvan",
    title: "5 Min Full Body Warm Up with Caroline Girvan",
    bucket: "warmup",
    difficultyTier: 1,
    durationSec: 303,
  },
  {
    id: "vid-wu-fb-total",
    youtubeId: "sF9C-wqtWzc",
    channelName: "FitnessBlender",
    title: "Total Body Cardio Warm Up Workout to Wake Up the Body and Mind",
    bucket: "warmup",
    difficultyTier: 1,
    durationSec: 357,
  },
  {
    id: "vid-wu-fb-beginner",
    youtubeId: "zdXZDuVX0nU",
    channelName: "FitnessBlender",
    title: "Beginner-Friendly Cardio Warm Up",
    bucket: "warmup",
    difficultyTier: 1,
    durationSec: 330,
  },

  // Cooldown (3)
  {
    id: "vid-cd-fb-5m",
    youtubeId: "u5Hr3rNUZ24",
    channelName: "FitnessBlender",
    title: "Fast 5 Minute Cool Down and Stretching Workout",
    bucket: "cooldown",
    difficultyTier: 1,
    durationSec: 360,
  },
  {
    id: "vid-cd-hr-10m",
    youtubeId: "_tPuCuiG5q8",
    channelName: "Heather Robertson",
    title: "10MIN Full Body Recovery / Mobility & Flexibility Routine",
    bucket: "cooldown",
    difficultyTier: 1,
    durationSec: 600,
  },
  {
    id: "vid-cd-hr-stretch",
    youtubeId: "gu8RXo4XvVI",
    channelName: "Heather Robertson",
    title: "Full Body Stretch & Cool Down",
    bucket: "cooldown",
    difficultyTier: 1,
    durationSec: 660,
  },

  // Strength tiers 1-3 (6)
  {
    id: "vid-str-jt-t1",
    youtubeId: "9gxDrl1tCpI",
    channelName: "Juice & Toya",
    title: "Full Body Dumbbell Workout",
    bucket: "strength",
    difficultyTier: 1,
    durationSec: 1200,
  },
  {
    id: "vid-str-jt-bicep-t1",
    youtubeId: "fkJNvdZ3CbQ",
    channelName: "Juice & Toya",
    title: "10 Minute Dumbbell Back & Bicep Strength Workout",
    bucket: "strength",
    difficultyTier: 1,
    durationSec: 660,
  },
  {
    id: "vid-str-hr-push-t2",
    youtubeId: "2NbL_byl370",
    channelName: "Heather Robertson",
    title: "30 MIN Full Body Strength - Dumbbells Only Push Workout",
    bucket: "strength",
    difficultyTier: 2,
    durationSec: 1800,
  },
  {
    id: "vid-str-jt-tempo-t2",
    youtubeId: "I0o2ebpegys",
    channelName: "Juice & Toya",
    title: "30 Minute Full Body Dumbbell Workout (Tempo Strength)",
    bucket: "strength",
    difficultyTier: 2,
    durationSec: 1860,
  },
  {
    id: "vid-str-dpt-kb-t3",
    youtubeId: "3Ry9vK6w9M4",
    channelName: "DanielPT",
    title: "25 Min Full Body Kettlebell Workout",
    bucket: "strength",
    difficultyTier: 3,
    durationSec: 1500,
  },
  {
    id: "vid-str-hr-metcon-t3",
    youtubeId: "Gy7uiuoOlEM",
    channelName: "Heather Robertson",
    title: "35 MIN Full Body Strength Workout (+ Sprint Finisher)",
    bucket: "strength",
    difficultyTier: 3,
    durationSec: 2100,
  },

  // Cardio tiers 1-3 (5)
  {
    id: "vid-car-jt-step-t1",
    youtubeId: "ZY0jD7_sRtg",
    channelName: "Juice & Toya",
    title: "20 Minute Step To The Beat Workout (Low Impact)",
    bucket: "cardio",
    difficultyTier: 1,
    durationSec: 1200,
  },
  {
    id: "vid-car-hr-low-t1",
    youtubeId: "cA11MYXhBfI",
    channelName: "Heather Robertson",
    title: "20MIN Low Impact Cardio At Home Workout (No Jumping)",
    bucket: "cardio",
    difficultyTier: 1,
    durationSec: 1200,
  },
  {
    id: "vid-car-jt-hiit-t2",
    youtubeId: "M0uO8X3_tEA",
    channelName: "Juice & Toya",
    title: "20 Minute Full Body Cardio HIIT Workout (No Repeat)",
    bucket: "cardio",
    difficultyTier: 2,
    durationSec: 1260,
  },
  {
    id: "vid-car-jt-mod-t2",
    youtubeId: "Okpb-ZX8a_k",
    channelName: "Juice & Toya",
    title: "30 Minute Full Body Cardio HIIT Workout (With Modifications)",
    bucket: "cardio",
    difficultyTier: 2,
    durationSec: 1800,
  },
  {
    id: "vid-car-dpt-hiit-t3",
    youtubeId: "3_FWsTDlOcc",
    channelName: "DanielPT",
    title: "30 Min Intense Bodyweight HIIT Workout",
    bucket: "cardio",
    difficultyTier: 3,
    durationSec: 1800,
  },

  // Mobility (4)
  {
    id: "vid-mob-tm-10m",
    youtubeId: "0VrLgzwTmTg",
    channelName: "Tom Merrick",
    title: "10 Minute Morning Mobility Routine (Follow Along)",
    bucket: "mobility",
    difficultyTier: 1,
    durationSec: 600,
  },
  {
    id: "vid-mob-tm-hip-12m",
    youtubeId: "jj2AAH6jbHk",
    channelName: "Tom Merrick",
    title: "12 Minute Hip Mobility Routine (Follow Along)",
    bucket: "mobility",
    difficultyTier: 1,
    durationSec: 720,
  },
  {
    id: "vid-mob-tm-beg-15m",
    youtubeId: "L_xrDAtykMI",
    channelName: "Tom Merrick",
    title: "15 Minute Beginner Stretch Flexibility Routine",
    bucket: "mobility",
    difficultyTier: 1,
    durationSec: 900,
  },
  {
    id: "vid-mob-tm-full-20m",
    youtubeId: "VdlN7kUfZZ4",
    channelName: "Tom Merrick",
    title: "20 Minute Beginner Stretching Routine V4",
    bucket: "mobility",
    difficultyTier: 2,
    durationSec: 1200,
  },

  // Core (4)
  {
    id: "vid-core-cg-braced",
    youtubeId: "_4TXcvnx32E",
    channelName: "Caroline Girvan",
    title: "10 Min Braced Core and Abs Workout at Home",
    bucket: "core",
    difficultyTier: 1,
    durationSec: 660,
  },
  {
    id: "vid-core-cg-classic",
    youtubeId: "YSqdzrmJAlw",
    channelName: "Caroline Girvan",
    title: "10 Min Classic Ab Workout (Bodyweight Only)",
    bucket: "core",
    difficultyTier: 1,
    durationSec: 660,
  },
  {
    id: "vid-core-cg-weighted",
    youtubeId: "5bgVXyP0IIM",
    channelName: "Caroline Girvan",
    title: "10 Min Weighted Abs - Dumbbell Ab Workout",
    bucket: "core",
    difficultyTier: 2,
    durationSec: 740,
  },
  {
    id: "vid-core-cg-20m",
    youtubeId: "1WIah0t1Bzw",
    channelName: "Caroline Girvan",
    title: "20 Minute Abs and Core Workout - Dumbbells + Bodyweight",
    bucket: "core",
    difficultyTier: 3,
    durationSec: 1260,
  },

  // Streak saver (3)
  {
    id: "vid-ss-tm-5m",
    youtubeId: "1a7URy4pLfw",
    channelName: "Tom Merrick",
    title: "5 Minute Morning Mobility V2 (Follow Along)",
    bucket: "streak_saver",
    difficultyTier: 1,
    durationSec: 327,
  },
  {
    id: "vid-ss-jt-10m",
    youtubeId: "kwEx3l998Ps",
    channelName: "Juice & Toya",
    title: "10 Minute Full Body Daily No Excuse Workout (Low Impact)",
    bucket: "streak_saver",
    difficultyTier: 1,
    durationSec: 600,
  },
  {
    id: "vid-ss-tm-5m-v1",
    youtubeId: "cacwri2wio4",
    channelName: "Tom Merrick",
    title: "5 Minute Morning Mobility Routine (Follow Along)",
    bucket: "streak_saver",
    difficultyTier: 1,
    durationSec: 327,
  },
];

export async function seedDatabase(db: PathFitDb) {
  await ensureAppStateRow(db);

  // Ensure default singleton row exists even if called directly on a fresh DB
  await db
    .insert(appState)
    .values({ id: 1 })
    .onConflictDoNothing({ target: appState.id });

  for (const ch of SEED_CHANNELS) {
    await db
      .insert(youtubeChannels)
      .values(ch)
      .onConflictDoNothing({ target: youtubeChannels.channelId });
  }

  for (const vid of SEED_VIDEOS) {
    await db
      .insert(videos)
      .values(vid)
      .onConflictDoNothing({ target: videos.youtubeId });
  }

  return {
    channelsSeeded: SEED_CHANNELS.length,
    videosSeeded: SEED_VIDEOS.length,
  };
}
