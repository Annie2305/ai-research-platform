---
title: "A shared file is checked from the workbench the read is made for, on the first and the last check, so another workbench's grant never stands in"
author: Annieteng
date: 2026-12-02
branch: feat/phase-5-security
cost: { minutes: 1, tokens: 1546 }
id: l-aad353b3
scope: repo
status: active
src: agent
touches:
  - apps/api/src/workbench/grants.ts
  - apps/api/src/files/files.ts
  - apps/api/src/simulation/worker.ts
  - apps/api/src/lineage/lineage.ts
---

## Decided
- Every read of another workbench's file or folder carries the workbench it is made from (`from`): an agent run's or a job's workbench. With it, only a grant to that workbench or to the user counts; membership of the source and other workbenches' grants don't. The final check (byte read, range read, verify, folder list) uses the same scope as the first, because a user in several workbenches can otherwise be authorised by a different grant after the first one is revoked.
- Grant coverage is resolved upward from the resource at every check and never cached, so revocation applies at the next check on every path.
- Lineage redaction keys hash the viewer workbench. It defaults to the root's workbench only for members there; a grantee must name the workbench it views from, or two grantee workbenches get identical keys for the owner's hidden nodes.
- Anything that copies an ID out of another workbench (simulation inputs, version provenance refs, agent-run refs) is filtered at serialisation by what the viewer can read now, not only the lineage graph.

## Tried and ruled out
- Re-checking only at job claim / tool start: a revocation between that check and the byte read went through another grant (review round 2 race tests revoke through a wrapped pool and fail without the scope).
- Budgeting lineage queries by edges: many edges into few nodes truncated graphs that fit; the budget counts new nodes.

## Watch out
- A new read path into files must pass `from`, or it reopens the cross-grant hole. Tests: grants.test.ts "review round 2".
- Accepted limits: an in-flight request whose check passed before a concurrent revocation may finish; details in ticket 25's Comments.

In the code:
- apps/api/src/workbench/grants.ts (`reaches`, `grantReachesFile(db, user, fileId, from)`), the only reader of `resource_grants`
- apps/api/src/files/files.ts (`file`/`read`/`version`/`readRange`/`verify`/`list` take `from`; `shownVersions`)
- apps/api/src/simulation/worker.ts (input byte read with the job's workbench)
- apps/api/src/lineage/lineage.ts (`workbench_id` viewer rule, node budget)
