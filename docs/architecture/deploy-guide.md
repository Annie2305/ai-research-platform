# Deployment guide

How to take the platform from a fresh clone to a running release on the company's Kubernetes (Phase 6 ticket 03).
It is written for a company engineer, or the coding agent that continues the work inside the company (ticket 08).

This page is the procedure. The reference facts (images and their commands, every environment variable, ports,
health checks, migrations) are in [deployment.md](deployment.md), and the chart's own rules are in the
[chart README](../../deploy/helm/arp/README.md). This guide links to both instead of repeating them.

**Coding agents:** never run `kubectl` or `helm` against a production cluster. Deploys go through CI after review
(ticket 08). Rehearse on the local kind cluster instead ([Rehearse on kind](#rehearse-on-kind)).

## What doesn't work yet

Read this first: today no install outside local/ci can serve users.

| Gap | What you see | Ticket |
|---|---|---|
| **No SSO.** `AUTH_MODE=dev` is the only mode, and the API refuses it outside `DEPLOYMENT_ENV` local/ci. The chart refuses it there too. | With the production values, the api pods exit at start with `AUTH_MODE="oidc" is not supported yet.` and restart in a loop. `helm install --wait` times out. The migrate hook, web, both workers, the Ingresses and the NetworkPolicies still deploy. | [04](../../.scratch/phase-6/issues/04-oidc-sso.md) |
| **No Python execution.** The Sandbox Manager isn't in the chart: its production runtime needs an ADR and IT approval (RA-01 C8, gate G1). | `python.PYTHON_EXECUTION_ENABLED: "false"` is **required** until 06 is done: RA-01's acceptance expired when Phase 6 deployment work started, and on expiry sandbox execution must be disabled ([security-boundaries.md](security-boundaries.md) › RA-01, Expiry). `run_python` then answers `tool_disabled`. | [06](../../.scratch/phase-6/issues/06-production-sandbox-runtime.md) |
| **Mock simulator only.** The real Simulator Service (`punderfill`) needs an adapter in the job-worker, built and verified inside the company. The Mock Simulator is for development and CI and is never deployed. | `jobWorker.simulator.url` stays empty: simulation jobs stay queued, submissions answer `simulator_unavailable`, and the built-in Domain Bundles aren't seeded. | [07](../../.scratch/phase-6/issues/07-punderfill-adapter.md) |
| **No model gateway.** The LiteLLM gateway's URL, its extra header, and whether that header is a secret are still open. The scripted development model is refused outside local/ci. | Chat has no model until the gateway is registered in the model catalogue. | [MVP 39](../../.scratch/mvp/issues/39-company-llm-gateway-litellm.md) |
| **No company CI.** | Build and push the images yourself (below) until the pipeline exists. | [05](../../.scratch/phase-6/issues/05-company-ci-pipeline.md) |

Until 04 and 39 are done, run the full procedure, including the smoke test, on the local kind cluster. On the
company cluster, stop at the server-side dry run under [Install](#install).

## Prerequisites

**Tools:** `git`, Docker with BuildKit (or the company CI), `kubectl`, `helm` (the chart was verified with Helm
4.3.3), `curl`, `jq` and `openssl`. For the kind rehearsal also `kind` and `shasum`.

**Cluster:**
- Kubernetes 1.27 or later (`kubeVersion` in `Chart.yaml`).
- A namespace you can create Secrets, ConfigMaps, ServiceAccounts, Deployments, Jobs, Services, Ingresses and
  NetworkPolicies in.
- An ingress controller with an IngressClass. The company chooses it; see [Ingress controller](#ingress-controller).
- A CNI that enforces NetworkPolicy, if you turn the policies on.
- Two DNS names, the **app origin** and the **content origin**, on different registrable domains (ADR-017), with a
  TLS certificate for each.

**Managed services** (deployment.md › Stateful dependencies):
- PostgreSQL 17, with backups.
- Redis 7.
- An S3 bucket with the AbortIncompleteMultipartUpload lifecycle rule (README › Object storage and packing).
- Later, the model gateway (MVP 39).

**Answers from company IT:** deployment.md › Open questions for company IT lists what the values need (registry,
mirrors, domains, addresses, how secrets are delivered, pod identity or static S3 keys).

## Rehearse on kind

`deploy/kind/up.sh` builds the api and web images, creates a local kind cluster with ingress-nginx and dev-only
PostgreSQL, Redis and S3, installs this chart with `deploy/kind/values-kind.yaml` and loads the synthetic seed (chart
README › Local validation on kind). It takes about 6 minutes on the first build. The app is then on
`http://arp.localhost:18080` and the content origin on `http://arp-content.localhost:18080`, on 127.0.0.1 only.

`up.sh` replaces Build, Push, Secrets, Values and Install below. After it prints Ready, go straight to the
[smoke test](#smoke-test) with the kind settings shown there (context `kind-arp`, namespace and release `arp`).
Remove it all with `kind delete cluster --name arp`.

## Point your shell at the company cluster

Every command from here on goes through two shell functions that name the cluster context and the namespace
explicitly, so nothing lands in the wrong cluster: your kubeconfig may also hold the kind cluster (`kind-arp`), with
a release of the same name. Set them once per shell:

```sh
KUBE_CONTEXT='<company context>' # PLACEHOLDER: see `kubectl config get-contexts`
NS=arp                           # PLACEHOLDER: the release namespace
RELEASE=arp; FULLNAME=arp        # the release, and the prefix of its resources (Install)
kubectl config get-contexts "$KUBE_CONTEXT" >/dev/null || echo "no such context: $KUBE_CONTEXT"
case "$KUBE_CONTEXT" in kind-*) echo "WARNING: $KUBE_CONTEXT is a kind cluster" ;; esac
k() { kubectl --context "$KUBE_CONTEXT" -n "$NS" "$@"; }
h() { helm --kube-context "$KUBE_CONTEXT" -n "$NS" "$@"; }
```

## Build the images

Build from the repository root. There are four images (deployment.md › Images):

| Image | Dockerfile | Deployed by the chart |
|---|---|---|
| `arp-api` | `apps/api/Dockerfile` | Yes: api, agent-worker, job-worker and the migrate hook, all from one tag |
| `arp-web` | `apps/web/Dockerfile` | Yes |
| `arp-sandbox-manager` | `apps/sandbox-manager/Dockerfile` | Not yet (ticket 06). CI needs it for the AC-13 suite (ticket 05). |
| `arp-sandbox` | `apps/sandbox-image/Dockerfile` | Never as a service. The Sandbox Manager runs it by digest (ticket 06). |

The Mock Simulator (`apps/mock-simulator/Dockerfile`) is for development and CI only.

Set the placeholders once, then build. `BASE_IMAGE` replaces the public base image with the company's copy (keep the
same version), `NPM_REGISTRY` points npm at the company mirror, and `PIP_INDEX_URL` points pip at the company's PyPI
mirror. Each argument defaults to the public source, so leave out the ones the company doesn't need.

```sh
REGISTRY=registry.example.com/arp                          # PLACEHOLDER: where the cluster pulls from
NODE_BASE=registry.example.com/mirror/node:22.22.0-bookworm-slim       # PLACEHOLDER
PYTHON_BASE=registry.example.com/mirror/python:3.13.18-slim-bookworm   # PLACEHOLDER
NPM_MIRROR=https://npm.example.com/                        # PLACEHOLDER
PIP_MIRROR=https://pypi.example.com/simple                 # PLACEHOLDER
TAG=$(git rev-parse --short=12 HEAD)                       # one tag per commit

docker build -f apps/api/Dockerfile --build-arg BASE_IMAGE=$NODE_BASE --build-arg NPM_REGISTRY=$NPM_MIRROR \
  -t $REGISTRY/arp-api:$TAG .
docker build -f apps/web/Dockerfile --build-arg BASE_IMAGE=$NODE_BASE --build-arg NPM_REGISTRY=$NPM_MIRROR \
  -t $REGISTRY/arp-web:$TAG .
docker build -f apps/sandbox-manager/Dockerfile --build-arg BASE_IMAGE=$NODE_BASE --build-arg NPM_REGISTRY=$NPM_MIRROR \
  -t $REGISTRY/arp-sandbox-manager:$TAG .
docker build -f apps/sandbox-image/Dockerfile --build-arg BASE_IMAGE=$PYTHON_BASE --build-arg PIP_INDEX_URL=$PIP_MIRROR \
  -t $REGISTRY/arp-sandbox:$TAG .
```

`docker build` builds for the machine it runs on. If the cluster nodes have another architecture (for example a
laptop with Apple silicon and `amd64` nodes), use `docker buildx build --platform linux/amd64` with the same
arguments, and either:
- add `--load`, so the image reaches the local image store and the push below works as written; or
- add `--push` instead, which pushes straight from the build. Skip the push below, and read the sandbox digest from
  the registry with `docker buildx imagetools inspect $REGISTRY/arp-sandbox:$TAG` (its `Digest:` line).

Without one of them, a `docker-container` builder leaves the result in its build cache only.

## Push the images

```sh
for image in arp-api arp-web arp-sandbox-manager arp-sandbox; do docker push $REGISTRY/$image:$TAG; done
docker inspect --format '{{index .RepoDigests 0}}' $REGISTRY/arp-sandbox:$TAG   # the digest SANDBOX_IMAGE will take (ticket 06)
```

Deploy the api and web images of the **same commit**: the chart takes one tag for each, and the values file below
sets both.

## Create the Secrets

The chart never creates a Secret: secret values reach the pods only by reference to Secrets that already exist in the
release namespace (chart README › Secrets are referenced, never created). Everything else in the values file lands in
ConfigMaps. The chart refuses secret-looking names and URLs with credentials in `extraEnv`, but that check goes by
name and pattern only: never put a secret in the values file.

Create the Secrets before the first install. If the company delivers secrets another way (Vault, External Secrets),
produce Secrets with the same names and keys and skip this section. Otherwise create them from files in a private
temporary directory, so no value appears in your shell history or in a process's arguments:

```sh
k get namespace "$NS" >/dev/null 2>&1 || kubectl --context "$KUBE_CONTEXT" create namespace "$NS"
SECRETS_DIR=$(mktemp -d)   # mode 700: only you can read it
# With an editor (not echo, which would put the values in your shell history), write two files, one KEY=value per
# line, values unquoted:
#   $SECRETS_DIR/arp-secrets.env   DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>?sslmode=verify-full
#                                  REDIS_URL=rediss://:<password>@<host>:6380
#   $SECRETS_DIR/arp-s3.env        AWS_ACCESS_KEY_ID=<access key id>        (only for S3 by static keys)
#                                  AWS_SECRET_ACCESS_KEY=<secret access key>
printf 'LINEAGE_REDACTION_KEY=%s\n' "$(openssl rand -base64 48)" >> "$SECRETS_DIR/arp-secrets.env"

k create secret generic arp-secrets --from-env-file="$SECRETS_DIR/arp-secrets.env"   # required (secrets.existingSecret)
k create secret generic arp-s3 --from-env-file="$SECRETS_DIR/arp-s3.env"             # optional (storage.s3.existingSecret)

# TLS for both hosts (ingress.app.tlsSecretName, ingress.content.tlsSecretName), unless TLS ends before the controller.
k create secret tls arp-app-tls --cert=<app-origin>.crt --key=<app-origin>.key
k create secret tls arp-content-tls --cert=<content-origin>.crt --key=<content-origin>.key

# Registry credentials (imagePullSecrets), if the registry needs them: a Docker config file with the registry's
# `auths` entry, also written into $SECRETS_DIR.
k create secret generic arp-registry --type=kubernetes.io/dockerconfigjson \
  --from-file=.dockerconfigjson="$SECRETS_DIR/registry-config.json"

rm -rf "$SECRETS_DIR"
```

Use TLS to the managed services, as above: `sslmode=verify-full` for PostgreSQL (node-postgres then checks the
server's certificate and host name) and `rediss://` for Redis (ioredis turns on TLS; the port is the provider's TLS
port). Both check the server against Node's built-in CA list. A provider certificate signed by a private CA needs that
CA in the pods (a mounted file named by `sslrootcert=` in the URL, or `NODE_EXTRA_CA_CERTS`), and the chart mounts no
such file yet: if the company's provider uses a private CA, that is a chart change to make first.

| Secret | Keys | Read by |
|---|---|---|
| `arp-secrets` | `DATABASE_URL`, `REDIS_URL`, `LINEAGE_REDACTION_KEY` (at least 32 characters). The key names can be changed with `secrets.keys`. | `DATABASE_URL`: api, workers and migrate. `REDIS_URL`: api and workers. `LINEAGE_REDACTION_KEY`: api. |
| `arp-s3` (optional) | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | api and workers |
| `arp-app-tls`, `arp-content-tls` | `tls.crt`, `tls.key` | the ingress controller |
| `arp-registry` (optional) | `.dockerconfigjson` | the kubelet |
| Later: model keys (MVP 39) | the `MODEL_SECRET_<NAME>` keys named in `agentWorker.modelSecrets.names` | agent-worker only |
| Later: simulator token (ticket 07) | `SIMULATOR_TOKEN` (`jobWorker.simulator.tokenKey`) | job-worker only |

Keep `LINEAGE_REDACTION_KEY` stable. Rotating it changes the redacted lineage references and invalidates the stored
idempotency replays (24 h; deployment.md › api).

## Write the values file

Start from [`deploy/helm/values-production.example.yaml`](../../deploy/helm/values-production.example.yaml), the
minimal production values file. Copy it out of the repository (it will describe one environment), then replace
every line marked **PLACEHOLDER** (a company answer: registry, domains, addresses, Secret names) and settle every
line marked **DECIDE** (an example choice that someone has to confirm). It passes `helm lint` and `helm template`
with the chart as committed, so a check that fails after your edits points at your change.

```sh
mkdir -p ~/arp-values                                                          # PLACEHOLDER: wherever the company keeps deployment config
cp deploy/helm/values-production.example.yaml ~/arp-values/production.yaml
VALUES=~/arp-values/production.yaml
```

What the example sets, and why:
- Both image repositories and tags; `imagePullSecrets`.
- `deploymentEnv` (never `local` or `ci`), and `auth.mode` as a placeholder until ticket 04.
- Both Ingress hosts on separate registrable domains, their TLS Secrets and the IngressClass. The public origins are
  derived from the hosts, so `appOrigin` and `contentOrigin` stay unset.
- The NetworkPolicies, with placeholder egress addresses for PostgreSQL, Redis, S3 and the model gateway, and the
  selector for the ingress controller's pods.
- `modelEndpointAllowlist`, the Secret names, the S3 bucket and region.
- `python.PYTHON_EXECUTION_ENABLED: "false"`, required by RA-01 until ticket 06 is done (keep it), and
  `agentWorker.providerAttribution` (D-01).

Everything else keeps its default from `deploy/helm/arp/values.yaml`: replicas (api 2, web 2, agent-worker 1,
job-worker 1, which is the recommended number), resources (starting points, not measurements), storage policy and
Library caps.

**Values merge with the chart's defaults.** Helm merges maps key by key, so a label you leave out of a selector
(for example `networkPolicy.ingressController.podSelector.matchLabels`) is still inherited from `values.yaml`. To drop
an inherited key, set it to `null`. Check what renders with `helm template` (below).

**S3 by pod identity** (IRSA, workload identity): set `storage.s3.existingSecret: ""` and put the role annotation
under `serviceAccount.annotations` (web gets its own service account, so the role never reaches it). With the
NetworkPolicies on, the pods then also need egress to the cloud's token service, or the SDK can't get credentials
and every S3 call fails. Add it as a second rule under `networkPolicy.egress.s3`, which only the api and the workers
get:

```yaml
networkPolicy:
  egress:
    s3:
      - to: [{ ipBlock: { cidr: 192.0.2.12/32 } }]   # PLACEHOLDER: the S3 endpoint
        ports: [{ port: 443, protocol: TCP }]
      - to: [{ ipBlock: { cidr: 192.0.2.14/32 } }]   # PLACEHOLDER: the token service (for example AWS STS, or its VPC endpoint)
        ports: [{ port: 443, protocol: TCP }]
```

The lists replace the defaults whole, so repeat the S3 rule. Ask company IT for the token service's address; on some
clouds it is a metadata endpoint on the node rather than an HTTPS service.

## Check what the chart refuses

The checks happen in two places, and `helm lint` runs only one of them as a gate:

| Check | Where | Fails `helm lint` | Fails `helm template`, `install`, `upgrade` |
|---|---|---|---|
| A missing required value; outside local/ci, `auth.mode: dev`, `ingress.scheme: http`, or a `localhost` / `*.localhost` Ingress host (an IP literal such as `127.0.0.1` is not refused by the schema) | `values.schema.json` | Yes | Yes |
| Equal app and content hosts, or one a subdomain of the other; chart-owned or secret names and URLs with credentials in `extraEnv` | the templates (`arp.validate`, `arp.checkExtraEnv`) | **No**: Helm 4.3.3 logs them as `level=INFO msg="funcMap fail"` and exits 0 | Yes |

So treat `helm template` as the gate, and read `helm lint`'s INFO lines.

**What the chart can't check:**
- That the two hosts are on different **registrable** domains (not `arp.company.com` and `arp-content.company.com`):
  that needs the public suffix list. Check it in review.
- With `ingress.enabled: false` (another proxy or the Gateway API in front, below), the chart only checks that the two
  origin strings differ. It doesn't check that they use https, or that one isn't a subdomain of the other. Check
  both yourself.

## Ingress controller

The company chooses the controller; the chart doesn't depend on one. The chart was verified with **ingress-nginx
controller-v1.15.1** (ticket 02), the project's last release: its repository was archived in March 2026, so the
company will likely run another controller. Everything controller-specific is an annotation value
(`ingress.app.annotations`, `ingress.content.annotations`), never a template.

What the app origin needs from any controller:

| Need | Why | Verified on ingress-nginx (chart defaults) | On another controller |
|---|---|---|---|
| Request bodies of at least 64 MiB | Files upload up to 50 MiB, plus multipart overhead | `nginx.ingress.kubernetes.io/proxy-body-size: "64m"`. A 48 MiB upload passed; 70 MiB got the controller's 413. | Its body size limit, at least 64 MiB |
| Request bodies streamed, not spooled | Uploads reach web as they arrive | `nginx.ingress.kubernetes.io/proxy-request-buffering: "off"` | Request buffering off, or enough buffer space for 64 MiB per concurrent upload |
| No response buffering for `text/event-stream` | Agent run events (`/api/v1/agent-runs/{id}/events`) and workbench events must arrive as they happen | `nginx.ingress.kubernetes.io/proxy-buffering: "off"`. Events arrived incrementally. The API also sends `X-Accel-Buffering: no` and `Cache-Control: no-transform`. | Response buffering off, or flush per write for that content type |
| An idle (read) timeout well above 15 s | An event stream stays open for the whole run; the API writes a keepalive comment every 15 s | The default 60 s `proxy-read-timeout` (no annotation). The keepalive across a quiet minute wasn't exercised: kind runs end in about 2 s. | An idle or read timeout of at least 60 s. A total-request timeout must allow the longest run. |
| A request timeout long enough for a 50 MiB upload | Slow clients | The defaults: ingress-nginx times between reads and writes (60 s), not the whole request | Any total-request timeout must allow 50 MiB at the slowest client you support |
| `pathType` `Prefix` and `Exact` | The content host routes only `/p/` (Prefix) and `/healthz` (Exact); everything else is the controller's 404 | Supported | Standard Ingress path types |
| Token paths kept out of access logs | `/p/<token>` (previews) and `/api/v1/downloads/<token>` (download links) carry live tokens; the platform hashes them in its own logs | Not configured by the chart | Redact or drop those path segments in the controller's access log format |

The content origin needs no annotation: it serves small `GET` responses.

To use another controller, null the three nginx keys (a `null` value drops an annotation), add its own, and point the
NetworkPolicies at its pods, in your values file:

```yaml
ingress:
  className: <the company's IngressClass>
  app:
    annotations:
      nginx.ingress.kubernetes.io/proxy-body-size: null
      nginx.ingress.kubernetes.io/proxy-request-buffering: null
      nginx.ingress.kubernetes.io/proxy-buffering: null
      # the controller's equivalents of the table above
networkPolicy:
  ingressController:   # must select the new controller's pods, or web and the content origin get no traffic
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: <controller namespace>
    podSelector:
      matchLabels:
        app.kubernetes.io/name: null   # drops the inherited ingress-nginx label (values merge key by key)
        <controller pod label>: <value>
```

Then check that the rendered peer selects the controller's pods:

```sh
helm template $RELEASE deploy/helm/arp -n $NS -f $VALUES -s templates/networkpolicy.yaml \
  | awk "/name: $FULLNAME-web\$/,/^---/" | grep -A8 'from:'                   # the labels the policy expects
kubectl --context "$KUBE_CONTEXT" get pods -n '<controller namespace>' -l '<controller pod label>=<value>'   # the controller's pods
```

The second command checks inside the namespace the policy selects, not across `-A`: that is what the peer matches.
For a controller in another namespace, keep **both** selectors. A namespace selector alone admits every pod in that
namespace; a pod selector alone matches only pods in the release's own namespace, so it misses the controller. With
both null the rule has no peer and the API server refuses it.

**Without the chart's Ingress** (the Gateway API, or a proxy outside the cluster): set `ingress.enabled: false`, set
`appOrigin` and `contentOrigin` (both required then), route the app host to the `<fullname>-web` Service (3000) and
only `/p/` and `/healthz` on the content host to `<fullname>-content` (8081), with the same needs as the table. The
full name is the release name plus `-arp` unless the release name already contains `arp` (release `platform`:
`platform-arp-web`). Read the names from the chart rather than guessing:
`k get svc -l app.kubernetes.io/instance=$RELEASE`, or before installing,
`helm template $RELEASE deploy/helm/arp -n $NS -f $VALUES | grep -A3 '^kind: Service$' | grep 'name:'`. The
chart renders no HTTPRoute. The chart checks much less in this mode ([Check what the chart refuses](#check-what-the-chart-refuses)), so
check yourself that:
- both origins are `https://`;
- they are on different registrable domains, and neither host is a subdomain of the other;
- `networkPolicy.ingressController` selects your gateway's or proxy's pods (or, for a proxy outside the cluster, the
  policies for web:3000 and api:8081 admit it), verified as above.

## Install

```sh
helm lint deploy/helm/arp -f $VALUES                                   # the schema; read any INFO "funcMap fail" lines
helm template $RELEASE deploy/helm/arp -n $NS -f $VALUES > /dev/null   # the gate for the template checks
helm template $RELEASE deploy/helm/arp -n $NS -f $VALUES \
  | kubectl --context "$KUBE_CONTEXT" -n $NS apply --dry-run=server -f -   # first install: the cluster's admission checks
```

The last command needs the namespace to exist (Create the Secrets). It sends every rendered object, including the
migrate Job, through the API server's validation and admission without creating anything. (`helm install
--dry-run=server` on a fresh install doesn't run admission.)

It is a **first-install** check as written. On an existing release, the migrate Job from the last install or upgrade
is still there and its pod template can't change, so a new api tag makes the dry run fail with `The Job
"<release>-migrate" is invalid: spec.template: … field is immutable`; and every object Helm created prints a
`last-applied-configuration` warning, which is harmless. Before an upgrade, drop the migrate Job from the dry run
(Helm replaces it at the upgrade anyway):

```sh
helm template $RELEASE deploy/helm/arp -n $NS -f $VALUES \
  | awk '/^---/{skip=0} /^# Source: .*\/migrate-job\.yaml$/{skip=1} !skip' \
  | kubectl --context "$KUBE_CONTEXT" -n $NS apply --dry-run=server -f -   # upgrade: everything but the migrate Job
```

**Until ticket 04, stop here on the company cluster:** the api pods can't start (What doesn't work yet). Then:

```sh
h upgrade --install $RELEASE deploy/helm/arp -f $VALUES --wait --timeout 10m
```

- The release name `arp` names every resource `arp-*`. Another release name gives `<release>-arp-*`, unless the name
  already contains `arp`; set `FULLNAME` to match.
- The migrate Job runs first (`pre-install` hook), with the release's api image, then the rest of the chart is
  applied. If migrate fails, the install fails and nothing else is created.
- On a first install the migrate hook runs before the NetworkPolicies exist; on upgrades its own policy applies.
- `--wait` returns once every Deployment is ready. Then run the [smoke test](#smoke-test).

## Smoke test

The same checks as ticket 01's evidence (with the Ingress and upload checks of ticket 02), as commands. Run them
after every install and upgrade. Until tickets 04 and 39 are done, the checks that sign in (from step 3) work only on
the kind cluster: there dev auth needs no sign-in, and the seeded workbenches use the scripted development model.

```sh
# Company cluster: KUBE_CONTEXT, NS, RELEASE, FULLNAME, k and h as set in "Point your shell at the company cluster".
# kind: the same block with KUBE_CONTEXT=kind-arp and NS=arp.
APP=https://arp.example.com              # PLACEHOLDER: the app origin. On kind: http://arp.localhost:18080
CONTENT=https://arp-content.example.net  # PLACEHOLDER: the content origin. On kind: http://arp-content.localhost:18080
AUTH='x-dev-user: researcher'            # kind only. Ticket 04 replaces it with how a script signs in.
```

**1. The release, this revision's migrate Job, and the pods.** The release is `deployed`; the migrate Job belongs to
the current revision and completed; every Deployment rolled out; no container restarted. The revision check applies
after an install or upgrade. A rollback runs no migrate hook, so after one the Job still carries the revision that
last ran it (the one you rolled back from, or earlier), not the new rollback revision: skip the two revision lines
and the `wait` then. If the upgrade failed in its migrate hook, the failed Job stays and `wait` times out: report that
Job (`k describe job $FULLNAME-migrate`, `k logs job/$FULLNAME-migrate`) as the evidence of the attempted upgrade, and
judge the recovery by the restored Deployments and endpoints (the rollout, image and restart lines below, then steps
2–7).

```sh
h status $RELEASE | grep '^STATUS'                                   # STATUS: deployed
REV=$(h history $RELEASE --max 1 -o json | jq -r '.[0].revision')
JOB_REV=$(k get job $FULLNAME-migrate -o json | jq -r '.metadata.annotations["arp/release-revision"]')
[ "$JOB_REV" = "$REV" ] && echo "migrate ran for revision $REV" || echo "FAIL: migrate Job is from revision $JOB_REV, release is at $REV"
k wait --for=condition=complete job/$FULLNAME-migrate --timeout=60s
k logs job/$FULLNAME-migrate                                         # "applied: …" or "migrations: up to date"
for d in web api agent-worker job-worker; do k rollout status deploy/$FULLNAME-$d --timeout=300s; done
k get deploy -l app.kubernetes.io/instance=$RELEASE -o json | jq -r '.items[] |
  "\(.metadata.name) \(.spec.template.spec.containers[0].image) ready=\(.status.readyReplicas // 0)/\(.spec.replicas)"'   # the tags you deployed
k get pods -l app.kubernetes.io/instance=$RELEASE -o json \
  | jq -r '.items[] | "\(.metadata.name) restarts=\([.status.containerStatuses[]?.restartCount] | add // 0)"'   # 0 each
k logs deploy/$FULLNAME-agent-worker | grep 'agent-worker started'
k logs deploy/$FULLNAME-job-worker | grep 'job-worker started'
```

The job-worker also logs that `SANDBOX_MANAGER_URL` isn't set, and keeps running (ticket 06).

**2. Both origins.** 200 from each health check; the content host serves nothing but `/p/` and `/healthz`.

```sh
curl -fsS $APP/healthz; echo                 # {"status":"ok"}: web
curl -fsS $CONTENT/healthz; echo             # 200: the api's content listener
for p in / /api/v1/me /p/; do curl -s -o /dev/null -w "$p %{http_code}\n" $CONTENT$p; done   # 404 each
```

**3. Signed in.** `/api/v1/me` answers 200 with the user. Then create a workbench to test in.

```sh
curl -fsS -H "$AUTH" $APP/api/v1/me | jq .
WB=$(curl -fsS -H "$AUTH" -H 'content-type: application/json' -d '{"name":"Smoke test"}' \
  $APP/api/v1/workbenches | jq -r .id)
```

**4. Upload and download.** 201, then the same bytes back. The bodies go through the controller, web's `/api` proxy,
the api and the object store.

```sh
head -c 3000000 /dev/urandom > smoke.bin
V=$(curl -fsS -H "$AUTH" -F path=/smoke/smoke.bin -F file=@smoke.bin $APP/api/v1/workbenches/$WB/files)
FILE=$(jq -r .file_id <<<"$V"); VER=$(jq -r .id <<<"$V")
curl -fsS -H "$AUTH" -o smoke.out $APP/api/v1/files/$FILE/versions/$VER/content && cmp smoke.bin smoke.out && echo identical
```

What this proves: a file of 288 KiB or more is written to S3 as its own object and verified there before the upload
answers 201, and the download reads it back from S3. So a 201 and identical bytes mean the bucket, the credentials
and the S3 egress work. (Smaller files are staged in PostgreSQL first and packed into S3 later by the job-worker; its
`storage metrics` log lines show that.) To see the object itself, list the bucket with the company's S3 tools, for
example `aws s3 ls s3://<bucket>/ --recursive`: object keys are opaque, so look for a new object of 3000000 bytes.

**5. The controller's body size.** A 48 MiB upload passes (201); 70 MiB is refused (413, from the controller or the
api). Anything else means the body size or buffering settings are wrong (Ingress controller).

```sh
head -c $((48 * 1024 * 1024)) /dev/urandom > big.bin
curl -sS -o /dev/null -w '%{http_code}\n' -H "$AUTH" -F path=/smoke/big.bin -F file=@big.bin $APP/api/v1/workbenches/$WB/files
head -c $((70 * 1024 * 1024)) /dev/urandom > too-big.bin
curl -sS -o /dev/null -w '%{http_code}\n' -H "$AUTH" -F path=/smoke/too-big.bin -F file=@too-big.bin $APP/api/v1/workbenches/$WB/files
```

**6. A preview on the content origin.** The preview URL is on the content origin and answers 200 there; the app
origin doesn't serve `/p/`. The URL carries a live token (5 minutes, re-usable), so the commands never print it.

```sh
printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' \
  | base64 --decode > smoke.png                                                    # a 1×1 PNG
P=$(curl -fsS -H "$AUTH" -F path=/smoke/smoke.png -F file=@smoke.png $APP/api/v1/workbenches/$WB/files)
URL=$(curl -fsS -H "$AUTH" -X POST \
  $APP/api/v1/files/$(jq -r .file_id <<<"$P")/versions/$(jq -r .id <<<"$P")/preview-token | jq -r .url)
case "$URL" in
  "$CONTENT"/p/*) curl -s -o /dev/null -w '%{http_code}\n' "$URL" ;;              # 200
  *) echo "FAIL: the preview URL is not on $CONTENT/p/; not fetched"; false ;;
esac
curl -s -o /dev/null -w '%{http_code}\n' "$APP/p/not-a-real-token"                 # 404
unset URL
```

**7. A chat run reaches the agent-worker**, and its events stream through the controller. This needs a workbench with
a model configured in Settings: on kind, the seeded CoWoS-AP6 (`01900000-0000-7000-8000-000000000101`) uses the
scripted development model. Elsewhere, after MVP 39, use one configured with the gateway model.

```sh
CHAT_WB=01900000-0000-7000-8000-000000000101   # PLACEHOLDER outside kind
S=$(curl -fsS -H "$AUTH" -H 'content-type: application/json' -d "{\"workbench_id\":\"$CHAT_WB\"}" \
  $APP/api/v1/sessions | jq -r .id)
RUN=$(curl -fsS -H "$AUTH" -H 'content-type: application/json' -d '{"text":"Hello"}' \
  $APP/api/v1/sessions/$S/messages | jq -r .id)
curl -sN -H "$AUTH" $APP/api/v1/agent-runs/$RUN/events        # events appear one by one; the stream ends with the run
curl -fsS -H "$AUTH" $APP/api/v1/agent-runs/$RUN | jq -r .status   # succeeded
```

If the events appear all at once when the run ends, the controller is buffering responses (Ingress controller).

**8. NetworkPolicies** (with `networkPolicy.enabled`). A pod outside the release can't reach the api. The image is a
placeholder for any image with `curl` the cluster can pull.

```sh
k run np-probe --rm -i --restart=Never --image='<curl image>' -- \
  curl -m 5 -sS http://$FULLNAME-api:8080/healthz             # times out
```

**9. A PostgreSQL outage (kind only).** Never on a shared or production database. The commands name the kind cluster
themselves (`kk`), whatever `KUBE_CONTEXT` says. Stop the dev PostgreSQL and watch the api leave the Service without
restarting, then come back; the api and worker pods must be the same before and after, with no restart:

```sh
kk() { kubectl --context kind-arp -n arp "$@"; }
KIND_APP=http://arp.localhost:18080
snap() { kk get pods -l 'app.kubernetes.io/instance=arp,app.kubernetes.io/component in (api,agent-worker,job-worker)' -o json \
  | jq -r '.items[] | "\(.metadata.name) restarts=\([.status.containerStatuses[]?.restartCount] | add // 0)"' | sort; }
BEFORE=$(snap); echo "$BEFORE"                        # restarts=0 each
kk scale deploy/arp-postgres --replicas=0
kk get pods -l app.kubernetes.io/component=api -w     # READY goes to 0/1, RESTARTS stays; Ctrl-C after ~30 s
curl -s -o /dev/null -w '%{http_code}\n' -H "$AUTH" $KIND_APP/api/v1/me   # 503 while the pod still serves, then 502 (no api ready)
kk scale deploy/arp-postgres --replicas=1 && kk rollout status deploy/arp-postgres
curl -s -o /dev/null -w '%{http_code}\n' -H "$AUTH" $KIND_APP/api/v1/me   # repeat until 200
AFTER=$(snap)
[ "$BEFORE" = "$AFTER" ] && echo "same pods, same restart counts" || { echo "FAIL: pods or restarts changed"; diff <(echo "$BEFORE") <(echo "$AFTER"); }
```

Expect it to be slow, not instant (measured on kind): with no api pod ready, each 502 took about 10 s to come back,
and the first one hung for about 70 s. After `rollout status` returned, `/api/v1/me` answered 200 again 7–24 s later in three kind runs:
PostgreSQL has to accept connections first, and the api pod returns to the Service after one successful readiness
probe (every 5 s; the probe needs two failures to take it out, one success to bring it back).

**10. An upgrade re-runs migrate and rolls the pods (kind only).** A configuration change (here the log level) must
give a new migrate Job and new pods. `--reuse-values` keeps the image tags `up.sh` set; on the company cluster use your
values file instead.

```sh
kk() { kubectl --context kind-arp -n arp "$@"; }
pods() { kk get pods -l 'app.kubernetes.io/instance=arp,app.kubernetes.io/component in (web,api,agent-worker,job-worker)' -o name | sort; }
JOB_BEFORE=$(kk get job arp-migrate -o jsonpath='{.metadata.uid}'); PODS_BEFORE=$(pods)
helm --kube-context kind-arp -n arp upgrade arp deploy/helm/arp --reuse-values --set logLevel=debug --wait --timeout 10m
echo "$PODS_BEFORE" | xargs kubectl --context kind-arp -n arp wait --for=delete --timeout=120s   # the old pods finish terminating
JOB_AFTER=$(kk get job arp-migrate -o jsonpath='{.metadata.uid}'); PODS_AFTER=$(pods)
[ "$JOB_BEFORE" != "$JOB_AFTER" ] && echo "migrate re-ran" || echo "FAIL: same migrate Job"
[ -z "$(comm -12 <(echo "$PODS_BEFORE") <(echo "$PODS_AFTER"))" ] && echo "every pod replaced" || echo "FAIL: some pods didn't roll"
helm --kube-context kind-arp -n arp upgrade arp deploy/helm/arp --reuse-values --set logLevel=info --wait --timeout 10m   # back
```

**Clean up:** `rm smoke.bin smoke.out big.bin too-big.bin smoke.png`, and remove the Smoke test workbench in the app
(its menu, then type its name to confirm). Removing it is a soft delete: its records are kept.

## Upgrade

1. Build and push the new images (above), with the new commit's tag.
2. Check the new migrations for anything that **removes** (a dropped table, column or view, a rename):
   `git diff --stat <deployed commit> <new commit> -- apps/api/migrations`, then read each new file. If one removes
   something, follow [Migrations](#migrations) below instead of step 3.
3. Set both tags in your values file and upgrade:

```sh
h upgrade $RELEASE deploy/helm/arp -f $VALUES --wait --timeout 10m
```

4. Run the smoke test.

Always upgrade from the complete values file, not `--reuse-values` or `--set`, so the file stays the record of what
runs. The migrate hook runs again first (`pre-upgrade`), with the new api image. A change to any ConfigMap rolls
every Deployment. An upgrade with no image or configuration change rolls nothing (standard Helm).

## Roll back

```sh
h history $RELEASE                                            # find the last good revision
h rollback $RELEASE <revision> --wait --timeout 10m
```

A rollback restores the earlier images and configuration. It **doesn't** undo migrations: the migrate hook runs only
on install and upgrade, and there are no down migrations. The older code then runs against the newer schema, which is
safe while the migrations in between only added things.

If one removed something the older code uses, the older code can't run on the current schema. In this order:
1. Stop every writer and check they are gone: `stop_writers` ([Migrations](#migrations)) must print `writers
   stopped`.
2. Restore the database from the backup taken before the upgrade, with the company's PostgreSQL tooling. Writes made
   since that backup are lost.
3. Start the old release: `h rollback $RELEASE <revision> --wait --timeout 10m`. It restores that revision's replica
   counts.
4. Run the smoke test (step 1's note on rollbacks applies).

## Migrations

How they run: the chart's `<release>-migrate` Job (`pre-install,pre-upgrade` hook) runs `migrate.ts up` with the
release's api image before the new pods start. It applies the pending migrations in order, then publishes the
builtin tool definitions. A failure fails the install or upgrade, and the old pods keep running. The Job is kept until
the next one replaces it, so `k logs job/$FULLNAME-migrate` shows the last run. The seed and `reset` never run in the
chart. Details: deployment.md › Migrations.

**Removing migrations.** During a rolling update the old pods run briefly against the new schema. That is fine when a
migration adds something. When it removes something (0013 dropped the `folder_paths` view), the old version must be
stopped first, or the change split into two releases:
- **Stop the old version first** (downtime). In this order: stop every writer, check the old pods are gone, take
  the database backup, then upgrade. `stop_writers` stops at a failed scale, and reports the writers stopped only on
  a *successful* pod listing that comes back empty (a failed listing, for example a timeout or a missing permission,
  is retried, never read as "none left"). The upgrade runs the migration, then restores the replica counts from the
  values file.

  ```sh
  stop_writers() {
    k scale deployment -l app.kubernetes.io/instance=$RELEASE --replicas=0 || { echo "FAIL: scale failed; writers may still run"; return 1; }
    local left
    while :; do
      left=$(k get pods -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component in (web,api,agent-worker,job-worker)" -o name) \
        || { echo "listing pods failed; retrying"; sleep 2; continue; }
      [ -z "$left" ] && { echo "writers stopped"; return 0; }
      sleep 2
    done
  }
  stop_writers
  # Only after "writers stopped": take the database backup with the company's PostgreSQL tooling, then
  h upgrade $RELEASE deploy/helm/arp -f $VALUES --wait --timeout 10m
  ```

- **Two releases** (no downtime): the first release stops using the thing, the second removes it. This is a change
  to the code and migrations, made in the repository before the release.

## Operating notes

**Probes and outages** (ticket 6-09; deployment.md › Services and ports):

| Pod | Startup and liveness | Readiness |
|---|---|---|
| web | `GET /healthz` on 3000 (this process only) | the same |
| api | `GET /healthz` on 8081, the content listener, which doesn't touch PostgreSQL | `GET /healthz` on 8080: 503 when PostgreSQL is unreachable |
| agent-worker, job-worker | none: process liveness | none |

- **A PostgreSQL outage** makes the api pods not ready, so they leave the Service **without restarting**, and come
  back on their own once PostgreSQL answers (on kind: 4–24 s after PostgreSQL was back; smoke test step 9).
  Previews on the content origin stop too, because the content Service shares the api pods' readiness and every preview is re-authorised against
  PostgreSQL.
- **What clients see** depends on where the failure is caught:

  | Situation | Answer |
  |---|---|
  | An api pod is serving and a request hits a database or dependency outage (the API's general error handler) | **503**, code `internal`, `retryable: true`, `Retry-After: 5` |
  | Routes with their own outage answers | An enqueue failure: 503 without `Retry-After`. A stored file the object store can't return: 500. A run event stream: 503 only when it opens; later it closes and the client reconnects. |
  | The content origin (`/p/{token}`) during a database outage | 500 |
  | No api pod is ready, or the api can't be reached at all | **502** from web's `/api` proxy, code `internal`, `retryable: true`, "The platform API is unreachable". It can take 10 s or more to arrive (over a minute for the first request on kind), so a slow 502 is not by itself a controller timeout. |

  A 502 with that message comes from web, not the controller: check api readiness first. A creating request without
  `Idempotency-Key` may already have taken effect before a 503.
- The workers keep running through an outage: each pass that fails is logged and retried. An agent run whose job hits
  the outage fails and isn't retried.
- Alert on api readiness, not on single 503s. The outside health checks (`$APP/healthz`, `$CONTENT/healthz`) report
  the web process and the content listener, not the database.

**Uploads** (ticket 6-10): files are limited to 50 MiB, and the web app refuses larger files before sending. When the
api refuses an upload early (over the limit, a bad path, a wrong content type), it answers at once and reads and
discards the rest of the body, for at most the route's size limit, 5 s without data and 30 s overall, so the
controller passes the api's answer (413, 422, …) instead of a 502. Past those bounds the api closes the connection
after answering, and the client can see a 502. Two known cases still give a 502 from web's proxy rather than the
api's answer: a controller that cuts the upload short, and an undeclared (chunked) body that really exceeds the limit
while the client is still sending. Browsers always declare the length, so the web app doesn't hit the second.

## Moving the repository into company Git

Done once, by the Product Owner with company IT, before anyone works from the company remote (version-control.md ›
Moving into the company). These are the steps; none has been run.

1. **Ask IT first** whether outside history is allowed, whether it must be scanned before the push, and whether
   commits must carry company identities.
2. **Tag `main`** as `v0.1.0-pre-company`, in a clone of the current remote, on `main` as it stands at the move:

   ```sh
   git fetch origin
   git tag -a v0.1.0-pre-company -m "main before the move into company Git" origin/main
   git push origin v0.1.0-pre-company
   ```

3. **Mirror the full history**, never a copy of the files: tickets and docs cite commit hashes.

   ```sh
   git clone --mirror <current remote URL> arp.git
   cd arp.git
   git log --all --format='%an <%ae>' | sort -u    # the author identities in the history (step 4)
   ```

   Run the company's scanner here if IT requires one.
4. **Author identities.** The commits so far carry a personal name and email. If the company requires company
   identities, rewrite them once, in this mirror, before anyone else clones: `git filter-repo --mailmap <mailmap
   file>`. That changes every commit hash, and filter-repo writes the old-to-new map to `filter-repo/commit-map` in
   the mirror. Keep a copy of it outside the mirror. Skip this step if the identities may stay.
5. **Push to the company remote:**

   ```sh
   git push <company remote URL> 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
   ```

   This pushes every branch and tag. `git push --mirror` would also push the old host's pull-request refs
   (`refs/pull/*`), which company remotes often refuse.
6. **Update the cited hashes** (only after step 4), as the first change on the company remote: in a normal clone of
   it, on a branch, replace every old hash cited in the tickets and docs with its new one, and commit the map with
   that change as `docs/archive/commit-map-pre-company.txt`, so old hashes stay traceable. The mirror is bare, so
   search a tree: `git grep -F <old short hash> HEAD -- docs .scratch` there, or plain `git grep` in the clone. Merge
   it by PR like any other change.
7. **From then on:** one short branch and PR per ticket, required CI (ticket 05), a protected `main`, and changes of
   direction recorded as ADRs (SSO, permissions from company groups, the punderfill adapter).
