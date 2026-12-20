---
description: Prescribe gentle mobility and active recovery sessions when sleep is under 6.0 hours, HRV drops 15% or more below baseline, or soreness/fatigue indicates a deload.
---

# Mobility & Recovery Protocol

Use this skill whenever:
- Overnight sleep is **`< 6.0` hours**.
- Overnight HRV drops **`>= 15%` below `baselineHrv`**.
- Post-workout debrief notes or `evaluate_plateaus` flag accumulated fatigue, high RPE (`>= 9`), or soreness/tightness.
- The 2-week ramp alternates from a prior `streak-saver` day.

## Stoic Principle

Adaptation is discipline, not surrender. Pushing heavy output on an under-recovered nervous system accumulates debt without earning fitness. Today's job is to keep the morning rhythm intact while restoring range of motion and lowering sympathetic tone.

## Session Design

- **Duration:** `10` minutes max if the 2-week wake-up ramp is active; `15–20` minutes otherwise.
- **Difficulty Tier:** `1` (gentle, restorative, nasal breathing, zero grinding).
- **Focus:** Check 14-day trainer notes (`recentLogs`) for specific tight areas (hips, thoracic spine, hamstrings, shoulders, low back) and mention the focus briefly.
- Call `create_session` with `skill: "mobility-recovery"`, `bucket: "mobility"`, `difficultyTier: 1`, and `targetDurationMin`.

## Communication Rules

- Name the exact biometric or note that triggered the downgrade (e.g., `"Sleep 5.6h"` or `"HRV down 18% vs baseline"`).
- Offer the evening shift gently: note that if energy rebounds later, replying `"tonight"` schedules a fuller session for the evening window.
- Never scold the athlete for poor sleep or missed rest.
