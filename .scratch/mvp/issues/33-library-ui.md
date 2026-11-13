# 33: Library UI

**What to build:** A Library view in the web app, reached from the workbench header. It shows Domain Bundles, skills, tools and prompts with their scope and version, and what the current snapshot enables. An owner can apply a bundle, review the draft, enable or disable items, and save. Owners and editors can create, edit (as a new version) and fork skills, prompts and preset tools. The chat input gets a picker that inserts a `message` prompt and asks for its variables (ADR-023, AC-19). Follow the conventions in `docs/implementation-handoff.md` §2.

**Blocked by:** 31 Domain Bundles, 32 Preset tools

**Status:** ready-for-agent

- [ ] The Library opens from the workbench header and has Bundles, Skills, Tools and Prompts sections, each item showing scope (Platform or Workbench), version and whether it's enabled
- [ ] Applying a bundle shows what will be added or changed before anything is saved; a stale save shows the `version_conflict` message
- [ ] A snapshot that came from a bundle shows the bundle, its version, "customised" when it applies, and "update available" when a newer version exists
- [ ] Creating, versioning and forking a skill, a prompt and a preset tool work end to end; `config_invalid` reasons are shown next to the item that caused them
- [ ] Viewers see the Library read-only; editors can author but not save the snapshot
- [ ] The chat input's prompt picker inserts a `message` prompt with its variables filled (E2E)
- [ ] Every control has an accessible name; Playwright selects by role and name
