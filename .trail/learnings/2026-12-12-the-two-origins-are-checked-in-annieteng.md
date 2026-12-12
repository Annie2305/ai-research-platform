---
title: "The two origins are checked in the chart templates, and on kind the Ingress is reachable only from this machine"
author: Annieteng
date: 2026-12-12
branch: feat/phase-6-deployment
cost: { minutes: 1, tokens: 0 }
id: l-7ec52cc1
scope: repo
status: active
src: agent
touches:
  - deploy/helm/arp/templates/_helpers.tpl
  - deploy/helm/arp/templates/networkpolicy.yaml
  - deploy/kind/cluster.yaml
---

## Decided
- The app and content hosts must differ, and neither may be a subdomain of the other. JSON Schema can't compare two values, so this check is a template failure in the chart's validation helper. It fails install, upgrade and template exactly like a schema error. The origins the apps read are derived from the Ingress hosts and can't be set by hand while the Ingress is on.
- Dev auth with an Ingress is allowed only for `localhost` / `*.localhost` hosts. The kind cluster publishes the controller on 127.0.0.1 only, and the kind script refuses any other port mapping. The chart can't see where a controller listens, so the loopback guarantee lives in the kind config.
- kind's default CNI (kindnet) enforces NetworkPolicy on kind 0.33 (checked with a deny test), so no Calico.
- Ingress and NetworkPolicies default to off: their hosts and addresses are company answers.

## Tried and ruled out
- Putting the same-host rule in values.schema.json: not expressible.
- Switching away from ingress-nginx, although the project was archived in March 2026 (controller-v1.15.1 is the last release): the ticket asked for nginx defaults. The annotations are values (null removes one), so the company's controller needs only values.

## Watch out
- NetworkPolicies trust pod labels: a pod given web's labels in the namespace reaches api:8080.
- Kubelet probes rely on the CNI allowing node traffic; check the company's CNI.
- With both ingress-controller selectors null, the rule has no peer and the API server refuses it.

In the code: deploy/helm/arp/templates/_helpers.tpl (arp.validate, derived origins), deploy/helm/arp/templates/networkpolicy.yaml, deploy/kind/cluster.yaml (listenAddress 127.0.0.1, port 18080).
