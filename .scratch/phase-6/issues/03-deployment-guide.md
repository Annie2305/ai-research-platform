# 03: Deployment guide for the company

**What to build:** One document a company engineer, or the coding agent inside the company (ticket 08), can follow from a fresh clone to a running release. `docs/architecture/deployment.md` stays the reference (images, variables, ports); the guide is the procedure and links to it instead of repeating it.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] `docs/architecture/deploy-guide.md`: prerequisites; building the four images with `BASE_IMAGE`, `NPM_REGISTRY` and `PIP_INDEX_URL`; pushing them; the Secrets to create, with each key named; a minimal production values file with every placeholder marked; `helm install`, `helm upgrade` and rollback; how migrations run on upgrade and what a removing migration needs (deployment.md › Migrations).
- [ ] What doesn't work yet and why, each linked to its ticket: no SSO (04), so the API refuses to start outside local/ci; no Python execution (06); the mock simulator only (07); the model gateway (MVP 39).
- [ ] A smoke test after install: the same checks as ticket 01's evidence, written as commands.
- [ ] Moving the repository into company Git, following `docs/agents/version-control.md` › Moving into the company: tag `main` as `v0.1.0-pre-company` first, `git clone --mirror`, and the author-identity question.
- [ ] Update the deployment.md intro, which still says Helm is Phase 6 work, to link to the chart and the guide.

## Comments
