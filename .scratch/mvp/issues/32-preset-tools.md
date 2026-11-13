# 32: Preset tools

**What to build:** A `preset` tool is a Library Item made of one builtin tool, fixed arguments and a narrowed input schema. The agent sees it as its own tool; a single platform dispatcher validates the call, merges the fixed arguments and invokes the base handler with the base tool's authorisation. In Phase 2 the base is the mock tool; ticket 34 uses it over the simulation tools. The handler allowlist test replaces the "exactly 8 tools" test (ADR-023, AR-4.6, AC-20).

**Blocked by:** 30 Library with platform and workbench scope

**Status:** ready-for-agent

- [ ] An owner or editor creates a workbench-scope preset; an admin registers a platform-scope one
- [ ] The model can't override a fixed argument: the merged call always carries the fixed value, and unknown properties are rejected
- [ ] A preset whose base is a preset or a script, or whose schema isn't a subset of the base schema, is rejected on create
- [ ] The `tool_executions` row records the preset's ID and version and the merged input
- [ ] The base tool's role check applies: a viewer's run can't use a preset over a write tool
- [ ] The handler allowlist test asserts the builtin handlers plus the `preset` dispatcher, and fails if any other handler is registered
- [ ] Duplicate tool names in a snapshot, or a name that shadows a builtin, are rejected with `config_invalid`
