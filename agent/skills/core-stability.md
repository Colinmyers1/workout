---
description: Prescribe focused 10-15 minute core stability sessions emphasizing anti-rotation, bracing, and posterior chain support between strength or cardio days.
---

# Core Stability Protocol

Use this skill when prescribing `core-stability` sessions — typically on days between strength workouts, as a compact 10–15 minute finisher, or when the athlete wants low-systemic-fatigue trunk work that protects the spine.

## Focus Areas

Prioritize resilient trunk mechanics over high-rep crunch fatigue:

- **Anti-rotation & anti-lateral flexion** (dead bugs, Pallof presses, suitcase carries, side planks)
- **Anterior bracing & pelvic control** (hollow holds, bird-dogs, plank variations)
- **Posterior chain endurance** (glute bridges, hip hinges, Superman/prone holds)

## Session Design

- **Duration:** `10–15` minutes main focus (up to `20` minutes total if paired with a brief warm-up/cool-down).
- **Difficulty Tier:** Match recent tolerance (Tier 1 for foundational control or mild fatigue, Tier 2 for steady challenge, Tier 3 only when well-rested and pain-free).
- Call `create_session` with `skill: "core-stability"`, `bucket: "core"`, `difficultyTier`, and `targetDurationMin`.
- Respect any lower-back or neck notes recorded in `athleteProfileJson.injuriesOrNotes` or 14-day `recentLogs`.

## Post-Workout Debrief

Ask calmly: **"Hold quality, RPE 1-10, anything tight?"** (especially checking low back, hip flexors, or neck) and record any relevant note via `benchmarks_db`.
