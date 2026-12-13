# 07: punderfill adapter, verified in the company

**What to build:** The adapter in the job-worker that connects the platform to the vendor's real Simulator Service, `punderfill`, as ADR-024 describes. Gate G3. The full brief is `docs/integrations/punderfill-adapter-handoff.md`. It has to be built inside the company, because it is verified against recorded vendor responses that stay in company-approved tools.

**Blocked by:** the open items of the adapter handoff §8

**Status:** needs-info

- [ ] The handoff §8 items answered: the vendor's answers, the bundle/punderfill agreement, `SIMULATION_TIMEOUT_S`, `Retry-After`, and approval of the platform changes the adapter needs
- [ ] Adapter built; AC-14 passes against recorded vendor responses in the company environment
- [ ] The chart's punderfill NetworkPolicy (02) switched on with the real address; S3 buckets and access for punderfill's inputs and outputs in place

## Comments
