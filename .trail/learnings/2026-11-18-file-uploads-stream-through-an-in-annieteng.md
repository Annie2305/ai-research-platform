---
title: File uploads stream through an in-house multipart reader into storage
author: Annieteng
date: 2026-11-18
branch: feat/phase-4-simulation
cost: { minutes: 13, tokens: 52668 }
id: l-890bc5dd
scope: repo
status: active
src: agent
touches:
  - "apps/api/src/files/routes.ts#streamedBody"
  - "apps/api/src/storage/storage.ts#prepare"
---

decided: Upload bodies stay raw streams (Fastify content-type parsers pass the payload through). multipartParts (apps/api/src/files/multipart.ts) streams the file part into Storage.prepare, which hashes while it streams to S3 (multipart, 8 MiB parts) and verifies with a streamed read; storage_objects.size/sha256 are NULL until the upload ends (migration 0012) because the uploading row must exist before the upload.
ruled out: Adding @fastify/busboy for multipart parsing: the permission system refused the npm install, so the parser is in-house (single file, 422 on anything malformed).
watch out: When an upload is refused mid-stream (413 at the 50 MiB cap, an invalid field after the file), the unread rest of the body stalls the next request on that keep-alive connection; the next test's fetch hung for 20 s. streamedBody in routes.ts sets Connection: close when req.raw.complete is false (and resumes the request otherwise). Any new streamed-body route needs the same wrapper.
