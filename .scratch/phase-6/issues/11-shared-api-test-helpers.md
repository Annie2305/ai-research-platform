# 11: One shared set of API test helpers

**What to build:** Many API test files (`apps/api/test/*.test.ts`, about 15 at the 2026-12-13 audit) define their own copies of the same small helpers: dev sign-in headers, creating a workbench or session, uploading a file, reading an error body. `apps/api/test/helpers.ts` already exists. Move the repeated helpers into it (or a sibling module) and have the test files import them, so a change to sign-in, upload or error shapes is made once. Behaviour of the tests must not change.

Source: `/ponytail-audit` of 2026-12-13, finding 3 (Product Owner, 2026-12-13: ticket it for a later cleanup; not part of the current queue).

**Blocked by:** —

**Status:** ready-for-agent

- [ ] List the duplicated helpers (name, files, differences between copies) in this ticket's Comments before changing anything; copies that differ on purpose stay local, with a one-line comment saying why.
- [ ] The shared versions live in `apps/api/test/helpers.ts` (or a module next to it) and every former copy imports them.
- [ ] The API suite passes with the same test count as before the change (only the known `trash.test.ts` flake allowed), run in a scratch copy on PostgreSQL created with `--locale=C`.
- [ ] `npm run typecheck` and `npm run lint` pass.

## Comments
