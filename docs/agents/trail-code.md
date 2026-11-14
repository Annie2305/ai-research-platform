# Trail-Code / graft

## Enabled on 2026-11-14

This machine has `trail` and `graft` 0.29.0. Claude Code project integration
is enabled. The current code map in `.trail/cache/` covers 51 files,
454 nodes and 1,000 edges. `trail status` reports it in sync.

Setup used:

```sh
DO_NOT_TRACK=1 trail init --agents claude --no-global --no-build --no-statusline --plain
DO_NOT_TRACK=1 trail build
```

The shared SessionStart hook is in `.claude/settings.json`; the remaining
hooks and CLI permissions are in `.claude/settings.local.json`, ignored by git.
The shared hook shim is `.trail/hook.cjs`. Global Claude settings and existing
frontend skills were left alone. No status line was enabled. Version 0.29.0's
Claude integration uses hooks and CLI instead of registering an MCP server;
the SessionStart hook injects the navigation and learning instructions, so
this project does not need a global Trail skill.

Start a new Claude Code session to load the configuration. A smoke check of
SessionStart returned its navigation/learning instructions successfully, and
`trail ask "file explorer rename move delete" --limit 3` located FileExplorer
and DeleteDialog. No application code or dependencies were changed.

Init scanned three past sessions locally with `--plain`, without calling
Claude to name findings. No historical learning was saved. Learnings start
empty and will be written to `.trail/learnings/` as qualifying decisions arise.
The init/build/smoke checks used `DO_NOT_TRACK=1`; that environment variable
only applies to those commands, not future Claude sessions.

Commit `.claude/settings.json`, `.trail/` shared files and this guide when
ready; caches and local settings stay ignored. No commit was made by setup.
The previous `graft/` map remains ignored as an unused legacy cache.

## Reduce repeated exploration

Use the Trail hooks, CLI and map to locate relevant files before opening source.
Read only the relevant source sections and validate conclusions against source:
the map is navigation, not the authoritative specification. Regular queries
refresh the map for working-tree changes. Avoid `build --deep` unless explicitly
needed: that mode invokes a model and consumes usage. Token savings depend on
the task and are not guaranteed.

## Survive compaction and session changes

A code map does not preserve the current task's reasoning or progress.
Before compaction or a handoff, append a short checkpoint to the active ticket's
`## Comments` section, following the local issue tracker conventions:

```md
### Checkpoint — YYYY-MM-DD HH:mm
- Goal and ticket:
- Completed changes and file paths:
- Checks run and results:
- Remaining work / exact next command:
- Decisions and reasons:
- Other agents' files to leave alone:
```

On resuming, read the ticket's latest checkpoint, implementation-handoff §2,
and the relevant map entries. Check the working tree before editing; a
checkpoint records past observations, not a guarantee of the current state.
Keep durable decisions in the existing ADR/spec documents rather than copying
the entire conversation into prompts. Never put credentials in checkpoints.

Persistent learnings help later sessions recover decisions, but do not replace
task checkpoints. Historical session mining without `--plain` may use Claude
and count toward usage; it is not required for the deterministic code map.

Reference: https://github.com/trailhq/Trail-Code
