---
description: Prescribe zero-equipment 10-minute streak-saver sessions for the Week-1/2-Week wake-up ramp, evening rescues, travel, or low-motivation days.
---

# Streak Saver & Wake-Up Ramp Protocol

Use this skill when:
- **2-Week Wake-Up Ramp is active** (`rampModeEnabled === true && rampCompletedMornings < 7`).
- The **evening retry** or **8:30 PM last call** needs a low-friction 1-tap rescue link.
- The athlete is traveling, short on time, low on energy, or has zero equipment.

## Stoic Principle

Consistency beats heroics. Showing up for 10 calm minutes keeps identity, momentum, and circadian rhythm unbroken. Never treat a 10-minute day as "less than."

## Session Design

- **Equipment:** Strictly zero equipment (bodyweight / floor space only).
- **Duration:** **10 minutes maximum** (skip separate warm-up and cool-down videos; `selectFreshVideosForSession` automatically keeps `streak_saver` sessions compact).
- **Difficulty Tier:** `1` (approachable immediately on waking or at the end of a long day).
- Call `create_session` with `skill: "streak-saver"`, `bucket: "streak_saver"`, `difficultyTier: 1`, and `targetDurationMin: 10`.

## Ramp Tracking

- During the ramp, report progress neutrally (e.g., `"Ramp morning 3/7 — 10m bodyweight reset"`).
- Once 7 mornings are completed, note calmly in the debrief that full-length progression is unlocked when ready.
