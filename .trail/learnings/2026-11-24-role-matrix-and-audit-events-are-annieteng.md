---
title: Role matrix and audit events are enforced and tested per operation
author: Annieteng
date: 2026-11-24
branch: feat/phase-5-security
cost: { minutes: 15, tokens: 71663 }
id: l-8b18cb97
scope: repo
status: active
src: agent
touches:
  - apps/api/src/workbench/authorization.ts
  - apps/api/src/catalog/tool-registry.ts
---

Decided: every tool call checks authorize(agent.run) and then the tool's required_permission, in the tool-registry wrapper, so a viewer (or a run whose user was demoted after admission) can't even use read tools; ADR-007 says tools run with the starting user's permissions and viewers can't run the agent. Audit events are written by one Fastify onSend hook keyed by method + route pattern (AUDITED_ROUTES in audit/audit.ts) instead of inside each module's transaction, because threading a recorder through Files, Library, Catalog and AgentConfigs was too invasive; the cost is that a crash between the effect's commit and the audit insert loses the event. Exceptions (review round 1): member changes write their success event inside the Members transaction (route sets req.auditRecorded so the hook skips it), and run_simulation's success is written inside Simulations.submit's transaction (SubmitContext.toolAudit). authorize also requires users.status = 'active' (403), so disabled users' runs stop at the next tool call. Denials are detected by AccessDenied (thrown only by authorize) or any 403 forbidden, which the error handler stores on req.auditDenial. Ruled out: a database trigger guaranteeing at least one owner per workbench, because presets.test, chat.test and others demote a sole owner directly with SQL; the last_owner rule lives in Members under the workbench row lock. Watch out: role-matrix.test.ts parses docs/api/platform-api.openapi.yaml with line regexes (2-space path keys, 4-space methods, 6-space operationId), so a reformatted contract breaks the parser, not the matrix; it runs on its own database because it stores simulator_capabilities and counts audit events by request ID.
