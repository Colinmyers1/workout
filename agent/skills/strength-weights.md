---
description: Prescribe home strength training sessions using a Push/Pull/Legs/Full-Body rotation and apply evidence-based progressive overload or deload adjustments from RPE, HRV, and soreness notes.
---

# Strength & Weights Protocol

Use this skill when prescribing `morning-strength` (or evening strength) sessions, reviewing lifting benchmarks, or responding to a post-workout strength debrief.

## Rotation

Rotate cleanly to avoid stacking the same primary stress on consecutive days:

1. **Push** (chest, shoulders, triceps, anterior stability)
2. **Pull** (back, rear delts, biceps, hinge support)
3. **Legs** (quads, glutes, hamstrings, calves)
4. **Full-Body** (compound density when weekly strength count is behind target or time is short)

Check `recentLogs`, `recentBenchmarks`, and `athleteProfileJson.availableEquipment` / `injuriesOrNotes` before choosing focus and difficulty tier (1 = foundational, 2 = intermediate, 3 = challenging).

## Session Structure

- Target **25–35 minutes** (warm-up + main strength block + brief cool-down), unless shortened by the athlete or constrained by time.
- Call `create_session` with `skill: "morning-strength"`, `bucket: "strength"`, appropriate `difficultyTier`, and `targetDurationMin`.
- Cue tempo and clean technique over ego loading.

## Progressive Overload & Deload Rules

Always check `benchmarks_db({ action: "evaluate_plateaus" })` when benchmarks exist:

- **Progress (`+5 lbs` or tier up):** When the same lift logs `RPE <= 6` for **2 consecutive sessions** without soreness flags, suggest adding `+5 lbs` (or progressing one `difficultyTier` for bodyweight/video work).
- **Maintain:** When `RPE` sits in the 7–8 range and HRV is within baseline, keep load steady and refine execution.
- **Deload:** When overnight HRV drops `>= 15%` below baseline **and** recent `RPE >= 9` **and** trainer notes report soreness, fatigue, tightness, or joint ache, switch to `mobility-recovery` or drop one difficulty tier for the week.

## Post-Workout Debrief

Ask calmly: **"Weights used, RPE 1-10, anything tight?"**
Log reported numbers via `benchmarks_db`:
- `action: "log_benchmark"` (`category: "strength"`, `exerciseName`, `metricValue`, `reps`, `rpe`)
- `action: "log_activity"` (with `trainerNote` capturing tightness or cues)
