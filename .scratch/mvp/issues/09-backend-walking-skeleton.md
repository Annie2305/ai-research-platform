# 09: Backend walking skeleton

**What to build:** The web app runs against the real API instead of the mock for identity and workbenches: PostgreSQL with versioned migrations, Docker Compose for the backend services, request IDs and the error envelope, dev auth that refuses to start outside local or CI, and membership-based authorisation. The workbench switcher works end to end on the real backend (AR-11, AR-13.2).

**Blocked by:** 08 Pi runtime spikes S-1a to S-1d

**Status:** ready-for-agent

- [ ] Compose starts API, PostgreSQL and Redis; health checks pass
- [ ] Create, list, get and rename workbench work through the real API; non-members get `not_found`
- [ ] The API refuses to start with dev auth outside local or CI
- [ ] Every response carries a request ID; errors use the contract's error envelope
- [ ] Existing switcher E2E tests pass against the real backend
