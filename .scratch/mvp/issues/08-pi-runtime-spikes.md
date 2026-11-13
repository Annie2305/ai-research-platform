# 08: Pi runtime spikes S-1a to S-1d

**What to build:** Verify the four Pi runtime assumptions behind ADR-012 and ADR-013 against the pinned pi-agent-core and pi-ai 1.5.2: concurrent Agents in one process, AgentMessage JSON round-trip, context-overflow detection, and abort reaching a running tool. Each spike stays as a regression test. A failure is escalated as an architecture change, not worked around.

**Blocked by:** 06 Phase 1 exit

**Status:** ready-for-agent

- [ ] S-1a: 20 concurrent scripted runs in one process produce independent, correct transcripts
- [ ] S-1b: AgentMessages from scripted and recorded provider output survive JSON round-trip unchanged
- [ ] S-1c: the scripted overflow error is detected; a note lists which approved providers still need recorded fixtures
- [ ] S-1d: aborting during a blocking tool delivers the abort signal to the tool and ends with stopReason aborted
- [ ] Results recorded in the Pi integration document's spike table; any failure escalated before further Phase 2 work
