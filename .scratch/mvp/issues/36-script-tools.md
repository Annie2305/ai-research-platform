# 36: Script tools

**What to build:** A `script` tool is a Library Item made of Python code and an input schema. When the agent calls it, the platform runs that code as a Python execution in the CPU sandbox through the same path as `run_python`, with the arguments staged as `/input/.platform/args.json` and file arguments staged as inputs. Users author script tools in the Library UI. The `underfill` bundle gains its analysis scripts (ADR-023, AR-4.7, AC-20).

**Blocked by:** 27 run_python analysis workflow, 33 Library UI, 34 Seeded underfill Domain Bundle

**Status:** ready-for-agent

- [ ] An owner or editor creates a workbench-scope script tool with code, an input schema and file parameters; an admin registers a platform-scope one
- [ ] A call produces a Python execution with the same limits, queue budget, concurrency caps, output validation and commit as `run_python`
- [ ] The code that runs is the definition's: `code_sha256` on the execution equals the tool version's, and nothing from the model's arguments is executed as code
- [ ] Lineage from an output names the script tool ID and version, the inputs, the agent run and the snapshot
- [ ] File arguments are authorised for read at call time and again at job start; a revoked input fails with `access_revoked`
- [ ] With `run_python` disabled in the snapshot, an enabled script tool works and `run_python` is blocked
- [ ] Cancellation and timeout behave as in ticket 28
- [ ] The handler allowlist test asserts 8 builtin handlers plus the two dispatchers
- [ ] The Library UI can create, version and fork a script tool; the `underfill` bundle's new version includes the analysis scripts from ticket 35
