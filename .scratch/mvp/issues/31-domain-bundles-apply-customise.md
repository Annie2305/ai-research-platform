# 31: Domain Bundles: register, apply and customise

**What to build:** A Domain Bundle is a versioned, immutable manifest of skill, tool and prompt versions plus default parameters. A Platform Admin registers platform-scope bundles; owners and editors create workbench-scope ones. An owner applies a bundle to get a draft snapshot, edits it, and saves. The snapshot records which bundle and version it came from and whether it was customised. A test fixture bundle is enough here; the real `underfill` bundle is ticket 34 (ADR-023, PR-2.6, AC-19).

**Blocked by:** 30 Library with platform and workbench scope

**Status:** ready-for-agent

- [ ] Registering a bundle validates its manifest: every reference exists, is approved, and is visible to the bundle's scope; a platform bundle that references a workbench item is rejected
- [ ] Applying a bundle returns a draft snapshot merged with the current one and saves nothing; saving goes through the normal `If-Match` path
- [ ] A snapshot saved unchanged after applying records `customised: false`; removing or re-versioning one manifest item records `customised: true`
- [ ] Publishing a newer bundle version changes no existing snapshot or run; the API reports that an update is available
- [ ] A bundle manifest can't contain a model
- [ ] Applying two bundles keeps both in `bundles` and rejects a tool-name collision with `config_invalid`
