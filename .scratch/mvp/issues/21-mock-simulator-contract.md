# 21: Mock Simulator and OpenAPI contract suite with service auth

**What to build:** A deterministic Python Mock Simulator implements the Simulator Service contract with mandatory service-token authentication on a restricted network, and a contract suite validates every response against the OpenAPI document (ADR-005, ADR-018, AC-14 mock run).

**Blocked by:** 19 Phase 3 exit

**Status:** ready-for-agent

- [ ] Outputs are a pure function of input hashes and parameters; test parameters control duration, failure, timeout and ignoring cancel
- [ ] Requests without a valid service token are rejected; only the job worker can reach the service
- [ ] The contract suite validates submit (including idempotent replay and key reuse), status, cancel cases, results, artefact checksums, error categories and the version header
- [ ] Platform client types are generated from the OpenAPI document
