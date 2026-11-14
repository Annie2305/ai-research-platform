# 14: Phase 2 exit

**What to build:** Confirm the Phase 2 exit criterion (users can chat with an agent and run a mock tool) and record evidence.

**Blocked by:** 11, 12, 13, 30, 31, 32, 33

**Status:** ready-for-agent

- [ ] AC-02, AC-03, AC-18 and the mock-tool parts of AC-16 pass
- [ ] The skill, prompt and bundle parts of AC-19 pass (ADR-023)
- [ ] Exit evidence recorded in the implementation plan

## Also fix while here (audit 2026-11-14)

- [ ] Verify real-backend cancellation never leaves a toolCall without its tool_result, including after tool completion. See [audit #4](../../../docs/audits/2026-11-14-ponytail-audit.md#4-cancelling-after-the-tool-call-finishes-leaves-a-tool-call-with-no-result).
- [ ] Verify null, array and non-JSON request bodies return 4xx, never 500, on the real backend. See [audit #8](../../../docs/audits/2026-11-14-ponytail-audit.md#8-a-json-body-of-null-or-an-array-returns-500).
- [ ] Verify real-backend reconnect after cursor expiry drops or repeats no events, with or without a cursor. See [audit #13](../../../docs/audits/2026-11-14-ponytail-audit.md#13-reconnecting-without-a-cursor-after-expiry-skips-one-event).
