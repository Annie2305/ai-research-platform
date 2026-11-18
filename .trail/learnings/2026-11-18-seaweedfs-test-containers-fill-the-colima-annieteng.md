---
title: SeaweedFS test containers fill the Colima disk unless removed with -v
author: Annieteng
date: 2026-11-18
branch: feat/phase-4-simulation
cost: { minutes: 27, tokens: 129162 }
id: l-b9db6325
scope: repo
status: active
src: agent
touches:
  - apps/api/test/global-setup.ts
---

watch out: The handoff's SeaweedFS command (docker run -d --name arp-s3-test ... chrislusf/seaweedfs:3.97) gives /data an anonymous volume. 'docker rm -f arp-s3-test' leaves it behind, and one API-suite run on S3 now writes about 11-15 GB into it (ticket 47 adds 9-50 MiB uploads per bucket). Leftovers filled the 98 GB Colima disk: the next SeaweedFS crashed at startup (raft panic, exit 2 or 255) and the S3 suite failed with 28 ECONNREFUSED-style errors that looked like code regressions. 'docker system df' under-reports this; 'colima ssh -- df -h /mnt/lima-colima' shows it. Remove the container with 'docker rm -f -v arp-s3-test', and check 'docker volume ls' for dangling hex volumes.
