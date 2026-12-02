# 26: Sandbox Manager and CPU sandbox security under RA-01

**What to build:** A dedicated, credential-less Sandbox Manager runs Python in ephemeral, no-network, least-privilege CPU sandboxes with enforced limits, staging inputs and collecting outputs without any sandbox network (ADR-016, RA-01 controls C1 to C7, AC-13).

**Blocked by:** 22 Simulation end to end, 23 Phase 5 prerequisites

**Status:** ready-for-agent

- [ ] Spike S-3 settles the mount and output-quota mechanism on the Compose runtime
- [ ] Only the Sandbox Manager holds the runtime socket, and it holds no DB, S3, Redis, LLM or application credentials
- [ ] Adversarial fixtures can't reach any network, host path, socket or secret; root filesystem writes fail; symlink, hard-link and device outputs are rejected
- [ ] Fork bomb, memory hog, CPU spin, output fill and timeout fixtures end with the right failure codes without affecting the host
- [ ] No container or staging directory remains after success, failure, timeout or cancel
- [ ] The RA-01 register is reviewed and updated

## Comments

**2026-12-02 (from ticket 23, D-03):** the limits are decided as the listed defaults, but the Product Owner expects to retune them for the company Kubernetes cluster. Read every limit (CPU, memory, PIDs, scratch size, output quota and file count, per-file size, per-workbench and platform-wide concurrency) from configuration with these defaults, not from constants, and list the variables in `docs/architecture/deployment.md`.
