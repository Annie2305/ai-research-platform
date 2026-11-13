# 11: Cancellation, one active run, interrupted-turn repair

**What to build:** Cancelling a run stops it promptly even if pub/sub delivery is lost; only one run per session can be active; a run interrupted by cancel or worker loss leaves a repaired, provider-valid transcript the session can continue from (ADR-013, ADR-022, AC-16 mock-tool parts).

**Blocked by:** 10 Agent chat tracer bullet

**Status:** ready-for-agent

- [ ] Cancel during a blocking mock tool ends the run as cancelled, and the turn is repaired
- [ ] With pub/sub disabled, cancel still completes through polling within the poll interval plus grace
- [ ] A second message while a run is active returns `run_active` (enforced by the database)
- [ ] Killing the agent worker mid-turn fails the run with `worker_lost`; the transcript keeps the tool call plus synthetic result and interruption entry; the session continues
- [ ] Agent runs are never retried automatically
