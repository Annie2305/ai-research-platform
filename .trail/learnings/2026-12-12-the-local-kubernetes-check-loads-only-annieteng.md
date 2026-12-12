---
title: The local Kubernetes check loads only our own images and tags each build uniquely
author: Annieteng
date: 2026-12-12
branch: feat/phase-6-deployment
cost: { minutes: 43, tokens: 90985 }
id: l-fea8704d
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/phase-6/issues/01-helm-chart-local-kind.md"
  - ".scratch/phase-6/issues/02-ingress-two-origins-networkpolicy.md"
  - ".scratch/phase-6/orchestrator.md"
  - ".scratch/phase-6/tickets.md"
  - deploy/helm/arp/.helmignore
  - deploy/helm/arp/Chart.yaml
  - deploy/helm/arp/README.md
  - deploy/helm/arp/templates/_helpers.tpl
  - deploy/helm/arp/templates/api.yaml
---

## Decided
The kind validation loads only the two images we build (api, web) into the cluster, tagged `kind-<image id>` per build, and lets the kind node pull the pinned PostgreSQL, Redis and SeaweedFS images itself. The chart's api liveness probe uses the content listener (8081, no database) and readiness uses 8080 (503 without PostgreSQL), so a database outage takes the api out of the Service instead of restarting it.

## Tried and ruled out
- `kind load docker-image` for the Docker Hub dependency images: fails on multi-platform images (`ctr ... digest not found`).
- A fixed `kind` tag: a rebuild plus re-run ran migrate with the new image but kept the old pods (pod template unchanged).
- `auth.mode` as an enum of implemented modes: makes production values unrenderable until SSO lands; a no-whitespace pattern is enough to stop a padded "dev " slipping past the guards.

## Watch out
- `kubectl exec ... | grep -q` under `set -o pipefail` fails at random (grep exits early, kubectl gets SIGPIPE 141); capture output first.
- Opening the kind app before `up.sh` finishes the seed provisions the dev user with a generated ID and the seed then fails; recreate the cluster.

In the code: deploy/kind/up.sh, deploy/helm/arp/templates/api.yaml (probes), deploy/helm/arp/values.schema.json.
