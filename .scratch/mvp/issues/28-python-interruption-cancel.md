# 28: Interruption and cancellation across Python execution

**What to build:** Cancellation and worker failures that happen during Python execution leave consistent, recoverable state across agent run, job and sandbox (ADR-022, full AC-16).

**Blocked by:** 11 Cancellation and repair, 27 run_python workflow

**Status:** ready-for-agent

- [ ] Cancel during `run_python` cancels the job, removes the container and commits no outputs; the session continues
- [ ] Killing the agent worker cancels its in-flight Python job; killing the job worker fails the job with `worker_lost` and cleans up the sandbox
- [ ] Restarting the Sandbox Manager yields `sandbox_lost` with cleanup; timeout commits the log
- [ ] A queued Python job whose shared input was revoked fails with `access_revoked`

## Comments

**2026-12-06 (from ticket 26):** Sandbox Manager robustness gaps carried here (ticket 26 › Known limits): a `wait` response that never arrives holds the slot until restart; a delayed `start` response can overrun the deadline by up to the 30 s engine timeout; a create that times out before the resource appears is only caught by the janitor; an expired cleanup attempt could touch a later execution with the same ID; concurrent DELETEs and an unmarked `.tmp-*` dir after a crash mid-acquire. Decide which to close while building interruption and cancel.
