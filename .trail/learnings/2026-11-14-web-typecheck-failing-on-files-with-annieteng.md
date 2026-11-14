---
title: "Web typecheck failing on files with ' 2' in the name means stray duplicate copies in the build output, not a code error"
author: Annieteng
date: 2026-11-14
branch: feat/phase-2-backend
cost: { minutes: 1, tokens: 1235 }
id: l-05eff77f
scope: repo
status: active
src: agent
touches:
  - apps/web/tsconfig.json
---

## Decided
When the web app's typecheck fails on files whose names contain " 2" (for example a routes type file), delete those duplicates from the ignored build output instead of looking for a code problem. They are copies created by macOS or a sync tool, not by the build.

## Watch out
The duplicates come back by themselves, so a typecheck that was green can turn red with no code change. They also appear in the test results folder. Both folders are git-ignored, so deleting is safe.

In the code:
- `apps/web/tsconfig.json` includes `.next/types`, which is why duplicates there break `npm run typecheck`
- `find apps/web/.next test-results -name "* 2*" -delete`, then `npm run typecheck`
- Seen 2026-11-14: 59 files such as `apps/web/.next/types/routes.d 2.ts`; exit 2 in `@arp/web` only.
