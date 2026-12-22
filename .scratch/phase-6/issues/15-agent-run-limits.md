# 15: An agent run has a limit on tool calls and on time

**What to build:** An agent run has no limit on how many tool calls or model turns it makes, nor on how long it runs: the agent configuration's `limits` holds only `python.job_timeout_s` (`apps/api/src/agent-config/schema.ts`). A model that keeps calling `get_simulation_status` in a loop, or that never converges on a recipe, spends tokens until the context window ends it (ADR-019). Ticket 13 makes the platform start runs without a person present, so the bound matters more. Add per-run limits that end a run cleanly when reached.

Source: Product Owner, 2026-12-23 (gap found in the fitness review of the recipe loop; ADR-026 › Consequences).

**Blocked by:** —

**Status:** ready-for-agent

- [ ] Limits in the agent configuration snapshot (`limits.run`: maximum tool calls, maximum model turns, maximum wall-clock seconds), with platform defaults and platform maximums from env, the same pattern as `limits.python.job_timeout_s` and `PYTHON_MAX_JOB_TIMEOUT_S`. Defaults are a Product Owner decision; propose values in the Comments.
- [ ] The agent-worker enforces them (`apps/api/src/agent-worker/runner.ts`): once a limit is reached, no further tool call starts (as `beforeToolCall` does for cancellation, ADR-022), the turn is closed consistently with ADR-013, and the run ends `failed` with a new failure code (for example `run_limit_reached`) naming the limit. Simulations it submitted keep running (D-06).
- [ ] Contract: the new failure code, and the limits in the agent configuration schema (version bump, `npm run generate`); mock API follows. Settings shows the limits under Advanced response settings.
- [ ] The web chat shows which limit ended the run.
- [ ] Tests: each limit reached, a run under the limits unaffected, a snapshot value above the platform maximum refused.
- [ ] `docs/conventions.md`: the limits and where they are enforced.

## Comments
