# 0004: Negative control for the no-duplicates proof

Status: accepted (Phase 4)

## Problem
A proof that always says PASS is only convincing if it can also say FAIL. Part of the Phase 4 duplicate
check rests on the fake provider's own rule (one success per provider + key), so it was not clear the
checks would notice a double send at all.

## Decision
- `UNSAFE_NO_DEDUPE=true` (delivery worker setting) turns OFF two protections on purpose: the fake
  providers ignore the idempotency key (each call filed under its own key, like a provider with no
  memory), and the worker skips its claim (lease).
- Refused unless `NODE_ENV` is development or test (config refuses to start; the proof script refuses too).
  Off by default. The worker logs a loud warning when it is on.
- `scripts/proof-no-duplicates.ts --negative-control` runs the SAME checks with it on and saves to
  `docs/proofs/phase-4-negative-control.txt`. No check was weakened or removed.
- Relay's own database rules (unique idempotency key, unique delivery per channel) are NOT switched off:
  they are not "the claim", and the negative control shows they hold on their own.

## What we gave up
- A dangerous switch now exists in the code. It is fenced by NODE_ENV, off by default, and loud when on.
- The number of double sends in the negative control depends on how many deliveries the worker kill
  catches mid-send (6 in the recorded run), so it varies run to run; it is the FAIL itself that matters.
