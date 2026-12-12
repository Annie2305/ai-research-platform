# 06: Production sandbox runtime on Kubernetes (RA-01 C8)

**What to build:** A way to run `run_python` sandboxes in the company's Kubernetes that IT approves, so Python analysis works in production. Gate G1, RA-01 C8: a production sandbox runtime ADR and IT approval, a Kubernetes no-network staging mechanism, and AC-13 plus the sandbox parts of AC-15 and AC-16 re-run and passing on that runtime.

**Blocked by:** company answers, IT approval

**Status:** needs-info

Today the Sandbox Manager starts containers through the container runtime socket (ADR-016, `apps/sandbox-manager`). That is accepted for local Compose and CI with synthetic data only. **RA-01's acceptance ends at the start of Phase 6 work, on non-synthetic data, or on 2027-05-13** (security-boundaries.md §8), so this is the first gate to close once real data is involved. Until then the chart (01) deploys without the Sandbox Manager.

Candidates to bring to IT, not decided: a dedicated node pool with a sandboxed RuntimeClass (gVisor or Kata Containers), with the manager creating Pods or Jobs through the Kubernetes API instead of an engine socket; or a separate sandbox host outside the cluster. Every choice must keep the existing guarantees: no network, read-only inputs, size-capped outputs, CPU/memory/time limits, deadline kills that are final once sent (ticket 50).

This is a security decision. People decide and sign off. A coding agent (ticket 08) may write the ADR draft, the code and the tests.

- [ ] Runtime chosen in an ADR and approved by IT
- [ ] Manager adapted; AC-13, and the sandbox parts of AC-15 and AC-16, pass on that runtime; RA-01 review log updated
- [ ] Chart (01) gains the Sandbox Manager behind a value

## Comments
