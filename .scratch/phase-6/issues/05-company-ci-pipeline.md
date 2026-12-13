# 05: Build, test and push in the company CI

**What to build:** The company CI builds the four images from source, runs the tests, and pushes the images where the cluster pulls them.

**Blocked by:** company answers

**Status:** needs-info

Product Owner, 2026-12-13: it isn't known whether the company has a standard pipeline that teams plug into. If it does, this ticket is a small configuration for that pipeline, not our own `azure-pipelines.yml`. Nothing else waits on it: every Dockerfile already builds from the repository root and takes `BASE_IMAGE`, `NPM_REGISTRY` and `PIP_INDEX_URL` (deployment.md › Building from a clean checkout).

Questions: a standard pipeline or our own (R-22 says Azure now, GitLab later); the registry path and image naming; the npm and PyPI mirrors; whether a runner has a container engine for the AC-13 sandbox suite (RA-01 C7, gate G2); how the sandbox image digest reaches `SANDBOX_IMAGE`.

- [ ] Questions answered and recorded here
- [ ] Images built, tested and pushed by the company CI; the AC-13 suite passes there (G2)

## Comments
