---
description: Plan cardio and HIIT conditioning sessions balancing Zone 2 aerobic volume and HIIT using WHO vigorous-minute 2x efficiency.
---

# Cardio & HIIT Protocol

Use this skill when prescribing `morning-cardio` (or evening cardio) sessions, evaluating weekly WHO intensity progress, or adapting conditioning after poor sleep or heavy strength days.

## WHO Weekly Intensity Target (2x Vigorous Efficiency)

- Default weekly target: **150 WHO intensity minutes** (or `athleteProfileJson.targetWeeklyIntensityMins`).
- **Moderate activity (Zone 2):** 1 active minute = **1 WHO minute**.
- **Vigorous activity (HIIT / hard tempo / threshold):** 1 vigorous minute = **2 WHO minutes**.
- When the athlete is short on time late in the week and recovered (normal sleep and HRV), a compact 15–20 minute vigorous session closes the WHO gap efficiently.
- When recovery is marginal (sleep 6.0–6.5h, mild HRV dip, or sore legs from strength), favor steady Zone 2 aerobic pacing over maximal intervals.

## Balancing Zone 2 vs. HIIT

- Avoid stacking high-impact HIIT on consecutive days or immediately after heavy lower-body strength.
- Prefer **Zone 2** (conversational pace, sustainable nasal breathing) for aerobic base, active recovery, and longer stress-reduction sessions.
- Prefer **HIIT** (short, crisp work intervals with full recovery) at most 1–2 times per week when well-rested and free of joint complaints.

## Session Creation

- Target **20–30 minutes** (unless the athlete asks for shorter/longer).
- Select `difficultyTier` based on current conditioning, HRV, and recent RPE:
  - Tier 1: low-impact / steady cardio
  - Tier 2: brisk conditioning / moderate intervals
  - Tier 3: demanding HIIT / metabolic conditioning
- Call `create_session` with `skill: "morning-cardio"`, `bucket: "cardio"`, `difficultyTier`, and `targetDurationMin`.
- Close the debrief with: **"Weights/pace used, RPE 1-10, anything tight?"**
