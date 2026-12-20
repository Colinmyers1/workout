---
description: Run Day-0 onboarding, pull the 30-day Garmin baseline, gather goals and constraints in 3-4 concise prompts, set 1-2 quarterly Objectives with leading and lagging Key Results, and confirm the 2-week wake-up ramp opt-in.
---

# Onboarding & Quarterly OKR Setup

Use this skill when the athlete is new (no baseline snapshot, no active OKRs, or incomplete athlete profile) or asks to reset their quarterly goals.

## Workflow

1. **Pull 30-day baseline first.**
   - Call `garmin_sync` with `mode: "baseline"` if Garmin is connected, or `mode: "status"` if unconfigured.
   - If Garmin returned baseline metrics (weight, VO2 max, resting HR, avg weekly intensity minutes, baseline HRV), summarize them calmly in one short line.
   - If Garmin is unconfigured or needs re-auth, invite the athlete to seed/re-auth Garmin with `python3 scripts/garmin-auth-seed.py --url <APP_BASE_URL> --sync-now` later (status shows in the Control Room at `/`), and gather approximate baseline numbers directly.

2. **Collect athlete context in 3–4 short, conversational prompts (one step at a time if chatting live):**
   - **Goals (12-week horizon):** What 1–2 concrete outcomes matter most right now (e.g., strength, aerobic capacity, consistency, body composition)?
   - **Equipment & constraints:** What home equipment is available (dumbbells, kettlebell, pull-up bar, mat, none), and are there any injuries, joint limitations, or movement notes to respect?
   - **Schedule & weekly targets:** Confirm preferred morning start time (default 7:00 AM ET), weekly WHO intensity target (default 150 mins), and weekly strength count (default 2 sessions).
   - **2-Week Wake-Up Ramp opt-in:** Explain calmly that enabling the ramp caps mornings to 10 minutes max (`streak-saver` or `mobility-recovery`) until 7 mornings are completed — habit before load. Confirm whether to keep it on (`rampModeEnabled: true`) or jump straight into full sessions.

3. **Draft and persist 1–2 quarterly Objectives with leading & lagging Key Results.**
   - Each Objective covers ~12 weeks (`startDate`: today ET, `targetDate`: ~84 days later).
   - Pair **leading KRs** (controllable weekly behaviors: `who_minutes`, `streak_days`) with **lagging KRs** (measurable outcomes: `weight`, `strength_weight`, `reps`, `pace_sec`).
   - Persist via `benchmarks_db`:
     - `action: "save_baseline"` (if baseline data was gathered manually or supplements Garmin)
     - `action: "update_athlete_profile"` (equipment, injuries/notes, goals summary, start time, weekly targets, `rampModeEnabled`)
     - `action: "upsert_okr"` (each Objective + Key Results)

4. **Close with calm clarity.**
   - Restate the active Objective(s), Key Results, and tomorrow's first scheduled step in 3–4 concise lines. Zero hype.
