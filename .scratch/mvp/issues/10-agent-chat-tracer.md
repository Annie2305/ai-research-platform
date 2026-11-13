# 10: Agent chat tracer bullet

**What to build:** A message sent in the web chat creates a queued agent run, which an agent worker executes with pi-agent-core using the scripted model provider and a mock tool. Events flow through Redis Streams to SSE and the browser. The complete per-turn transcript is persisted, and a reopened session continues from it (ADR-008, ADR-012, ADR-013, AC-03).

**Blocked by:** 09 Backend walking skeleton

**Status:** ready-for-agent

- [ ] Only the agent-runtime module imports Pi (enforced by lint); versions pinned exactly
- [ ] Sending a message streams tokens and tool events to the browser; closing the browser doesn't cancel the run
- [ ] Replay from Last-Event-ID within the retention window has no gaps; an expired cursor returns `cursor_expired` plus persisted state
- [ ] The transcript holds every user, assistant (with tool calls) and tool-result message; no per-token rows exist
- [ ] Reopening a session and continuing sends a provider-valid history
- [ ] Provider attribution comes from required configuration with no implicit default
