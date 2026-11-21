---
title: Mock run state and time form one snapshot
author: Annieteng
date: 2026-11-21
branch: feat/phase-4-simulation
cost: { minutes: 28, tokens: 35819 }
id: l-2a32621c
scope: repo
status: active
src: agent
---

## Decided
- RunStore snapshots the immutable Run and its timestamp under one lock because cancellation can otherwise separate the state read from the clock read and expose successful artefacts for a cancelled run.

## Tried and ruled out
- Calling time.time() directly for run progression lets wall-clock corrections make a terminal run active again.

## Watch out
- Keep this snapshot rule for status, manifest/artefact reads, cancellation, and idempotent replay. Use the elapsed monotonic clock anchored to UTC for response timestamps.
