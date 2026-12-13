# 12: The dev seed survives a sign-in that happens first

**What to build:** On kind (`deploy/kind/up.sh`) and in Compose, the dev seed (`apps/api/src/db/dev-seed.ts`) inserts the dev users with fixed IDs and then their workbenches. If someone opens the app before the seed has run, dev auth provisions the same dev subject first (`apps/api/src/identity/dev-auth.ts`, `findOrProvisionUser`) with a new ID. The seed's user insert is then skipped (`ON CONFLICT DO NOTHING` on the identity), and the workbench insert fails on its foreign key to the fixed user ID, so the seed fails and the cluster has to be re-created (ticket 01, Known limits). Make the seed work whichever comes first. Dev-only: production never runs the seed.

Source: `/ponytail-audit` of 2026-12-13, finding 4 (Product Owner, 2026-12-13: ticket it for a later cleanup; not part of the current queue).

**Blocked by:** —

**Status:** ready-for-agent

- [ ] Confirm the failure first with a test: provision the researcher through dev auth, then run `seedDev`; record the error in Comments.
- [ ] After the fix, the same order succeeds, and the seeded workbenches, memberships and model configs belong to the user that dev auth signs in as (whatever its ID). Running the seed twice is still a no-op.
- [ ] E2E tests that rely on `DEV_SEED` IDs still pass, or the ticket says which ones changed and why.
- [ ] Wherever the "seed race" is still listed as a known limit (chart README, deploy guide, handoff), it is removed; ticket 01's Comments stay as history.
- [ ] `npm run typecheck`, `npm run lint` and the API suite pass (scratch copy, PostgreSQL `--locale=C`).

## Comments
