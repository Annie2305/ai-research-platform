# 13: The agent continues on its own when its simulations finish

**What to build:** Today `run_simulation` returns at once and the agent can only poll `get_simulation_status` inside its turn (`apps/api/src/simulation/tools.ts`). A real simulation (punderfill, minutes to hours on GPU) outlives the turn, so a researcher has to come back and type "continue" after every round. Iterating on a recipe (generate, simulate, analyse, revise) then needs a person at every step. Build the platform side of ADR-026 (Proposed): when the simulations an agent run submitted have all finished after that run ended, the platform starts one follow-up run in the same chat, which tells the agent what finished, so the agent reads the results and carries on.

Source: Product Owner, 2026-12-23 (fitness review of the recipe → simulate → analyse → iterate loop). Design and open decisions: ADR-026 in `docs/decisions/initial-adrs.md`; the wider optimisation loop is ticket 14.

**Blocked by:** — (the Product Owner decisions below have defaults; build on them unless they change)

**Status:** ready-for-agent

## Behaviour (ADR-026 defaults)

- **When.** An agent run ended `succeeded` while at least one simulation it submitted (`jobs.agent_run_id`) was still `queued` or `running`. When the last of that run's simulation jobs reaches a terminal state, the run is *due* a continuation. A run that ended `failed` or `cancelled` gets none (the user stopped it, or it broke; D-06 keeps their simulations running but doesn't restart the agent). A run whose simulations all finished before it ended gets none (it saw them itself).
- **At most one per run**, enforced in the database (a unique `agent_runs.continues_run_id`), so a crash or two workers can't start two.
- **Who drives it.** A sweep in the job-worker loop (it already owns simulation state and has PostgreSQL and Redis) finds due runs, so a lost event or a crash is recovered at the next pass. It never calls the model; it creates the run and enqueues it on the agent queue like `sendMessage`.
- **Session busy.** If the chat has an active run (the user typed meanwhile), the continuation waits; the next sweep after that run ends creates it. Its message then covers every finished simulation not yet reported.
- **Identity.** The continuation runs as the original run's user and authorises `agent.run` *now*, in the transaction that creates it. A user removed, demoted to viewer or disabled since then gets no continuation (recorded, not raised). The agent-worker's existing claim check still applies.
- **Chain cap.** At most `AGENT_AUTO_CONTINUE_MAX` (default 5) automatic runs in a row since the user's last own message. The run that would exceed it is not created; the chat shows a notice instead, so a loop that never converges stops and costs nothing more.
- **Context window.** The same ADR-019 checks as `sendMessage`. A continuation that would exceed the window is not created; the chat shows the notice "start a new chat" instead of a failed run.
- **Message.** A platform-authored entry starts the run (`role: "user"` for the model, marked `origin: "platform"` for the UI, stripped before the model like `attachments`). It lists, per simulation: label, simulation ID, terminal status, error code if any, and the result files (path and version ID) from `get_simulation_results`. Plain text, no model-visible markup the user could forge: a user message can't set `origin`.
- **Lineage.** The continuation run records `continues` → the earlier run, and `used` → each result file version it reports.
- **Kill switch.** `AGENT_AUTO_CONTINUE=false` (env, default true) turns it off everywhere.

## Checklist

- [ ] Migration: `agent_runs.continues_run_id uuid UNIQUE REFERENCES agent_runs(id)`, `agent_runs.trigger text NOT NULL DEFAULT 'user' CHECK (trigger IN ('user','simulations_finished'))`, and what the sweep needs to find due runs cheaply and to record a skipped continuation (reason: `chain_limit`, `context_exceeded`, `not_authorized`, `disabled`).
- [ ] One run-creation path: factor the body of `Chat.sendMessage` (`apps/api/src/chat/chat.ts`) so the user path and the continuation path share the active-run check, `repairInterruptedTurns`, the configuration snapshot, the ADR-019 checks, the transcript entry, lineage and the enqueue-or-fail handling. No second copy of those rules.
- [ ] Sweep in the job-worker (`apps/api/src/job-worker/`), with the behaviour above; idempotent under two workers and a crash between commit and enqueue (the enqueue-failure path fails the run as `sendMessage` does).
- [ ] `run_simulation` description and the underfill skill: "the platform resumes you when the simulations finish; don't poll in a loop". New skill version in the bundle (versions are immutable).
- [ ] Contract (`docs/api/platform-api.openapi.yaml`, version bump, `npm run generate`): `AgentRun.trigger`, `AgentRun.continues_run_id`, the transcript message `origin`, and a workbench event `agent_run_started` (`session_id`, `run_id`, `trigger`) plus `agent_continuation_skipped` (`session_id`, `reason`). Mock API (`apps/mock-api`) follows.
- [ ] Web: an open chat attaches to a run it didn't start (on `agent_run_started` for its session, and on reconnect); a platform entry renders as a notice ("Simulations finished; the agent continues"), not as the user's words; a skipped continuation renders its reason.
- [ ] Tests: API (due/not due for each case above, at most one under concurrency, busy session then later, chain cap, context, revoked user, kill switch); job-worker crash between create and enqueue; E2E on the Mock Simulator: submit, the turn ends, the result arrives, the agent continues without a new user message.
- [ ] `docs/conventions.md` › Simulations: one sentence on continuations; README if a suite changes.

## Open for the Product Owner (defaults in force)

1. Always on, or per workbench (an agent-config snapshot setting)? Default: always on, env kill switch.
2. Chain cap: 5?
3. Continue after a run the user cancelled with "Keep simulations running"? Default: no.

## Comments
