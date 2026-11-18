---
title: "Object storage uses SeaweedFS locally, a guarded filesystem store in tests, and is resolved lazily"
author: Annieteng
date: 2026-11-14
branch: feat/phase-3-storage
cost: { minutes: 32, tokens: 290815 }
id: l-bb631a45
scope: repo
status: active
src: agent
touches:
  - apps/web/app/globals.css
  - docs/conventions.md
  - tests/e2e/workbench-removal.spec.ts
  - apps/api/migrations/0009_object_storage.sql
  - apps/api/src/storage/object-store.ts
  - apps/api/src/storage/config.ts
  - apps/api/src/storage/storage.ts
  - apps/api/test/storage.test.ts
  - apps/api/test/job-worker-process.test.ts
  - apps/api/src/files/files.ts
---

## Decided
- Local S3 stand-in is SeaweedFS, not MinIO: MinIO images could not be pulled from Docker Hub/quay on this machine.
- Without an S3 endpoint, local/ci runs use a directory-backed object store; it is refused outside local/ci (no host paths in production).
- The file service resolves its storage on first use, not at construction, so building the app (startup/health tests) needs no storage configuration.
- The job-worker process test uses its own database: the worker packs every workbench it sees and would disturb other test files' staged versions.

## Tried and ruled out
- Resolving storage eagerly in the file service constructor: the startup health test builds the app with no DEPLOYMENT_ENV and failed with a filesystem-store refusal.

## Watch out
- SeaweedFS creates volumes per bucket; with a low -volume.max, PUTs hang silently after a few test runs (each run makes a new bucket). Use -volume.max=200.
- Orphan cutoffs must be computed in SQL: comparing microsecond DB timestamps to a millisecond JS clock missed just-created objects.
- Test-wide orphan detection with grace 0 can orphan another test file's in-flight upload; scope it to the test's workbench.

In the code:
- apps/api/src/storage/{config,default,storage,object-store}.ts, apps/api/src/files/files.ts (lazy `storage` getter)
- apps/api/test/global-setup.ts (TEST_S3_ENDPOINT), apps/api/test/job-worker-process.test.ts
- docker run -d -p 127.0.0.1:58333:8333 chrislusf/seaweedfs:3.97 server -s3 -dir=/data -volume.max=200
