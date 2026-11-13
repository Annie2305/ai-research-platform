# 12: Context window fail-fast

**What to build:** Oversized conversations fail fast with a structured `context_exceeded` error: rejected at admission before a run is created, or failed at run time when the provider reports overflow. No truncation or compaction (ADR-019, AC-18).

**Blocked by:** 10 Agent chat tracer bullet

**Status:** ready-for-agent

- [ ] Admission check rejects an oversized message with 409 `context_exceeded` and creates no run
- [ ] A scripted overflow during a run fails it with `context_exceeded`, repairs the turn, and sends the code over SSE
- [ ] The session shows context usage
