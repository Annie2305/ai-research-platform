---
title: Next standalone reads deployment origins at runtime
author: Annieteng
date: 2026-11-21
branch: feat/phase-4-simulation
id: l-99c38256
scope: repo
status: active
src: agent
touches:
  - apps/web/next.config.ts
---

## Decided
- Use runtimeEnv in apps/web/lib/api-backend.ts to read deployment environment variables through computed process.env keys because company CI builds one standalone image for every deployment.

## Tried and ruled out
- next.config.ts rewrites and headers freeze their environment values at next build. A direct process.env.NEXT_PUBLIC_CONTENT_ORIGIN read is also eligible for build-time inlining.

## Watch out
- Keep /api out of apps/web/proxy.ts's matcher because Next buffers proxy bodies at a 10 MB default. The app/api/[...path]/route.ts handler preserves streaming uploads up to the API's 50 MiB limit and streams SSE back to the browser.
