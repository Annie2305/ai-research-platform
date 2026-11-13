# 24: Role-matrix enforcement and audit events

**What to build:** Every API operation and agent tool enforces the owner, editor and viewer capability matrix on the server, and privileged actions are recorded as append-only audit events (PR-1.4, ADR-007, AR-13.4).

**Blocked by:** 22 Simulation end to end, plus Phase 4 exit

**Status:** ready-for-agent

- [ ] A test exercises every API operation and tool against all three roles
- [ ] A tool in a run started by a user is held to that user's role
- [ ] The last owner can't be removed or demoted
- [ ] Audited actions produce audit events with request ID and outcome
