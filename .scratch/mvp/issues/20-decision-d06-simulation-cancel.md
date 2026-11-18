# 20: Decision D-06: whether cancelling an agent run cancels its simulations

**What to build:** The Product Owner confirms or changes the proposed default: cancelling an agent run does not cancel simulations it already submitted (PR-3.6, ADR-022).

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Decision recorded in the spec's open-decisions table (D-06) with date
- [x] If changed, the cancellation flow in the component architecture is updated before ticket 22 starts

## Comments

- 2026-11-18: The Product Owner changed the default: the user decides. When an agent run with active simulations is cancelled, the user is asked whether to stop those simulations too (default: keep them running). Recorded in the spec (PR-3.6, D-06 row) and the component architecture §4.2. The contract change (a `cancel_simulations` choice on `cancelAgentRun`, whose description now says it doesn't cancel simulations) and the confirmation UI are added to ticket 22.
