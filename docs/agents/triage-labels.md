# Triage Labels

The skills speak in terms of five canonical triage roles, plus `done`, which this repo adds. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |
| (none)                     | `done`               | Finished and committed                   |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

**`done`:** set it when a ticket's work is committed and its checkboxes are ticked (or explained in `## Comments`), in the same commit as the work. A `Blocked by:` ticket counts as cleared only when it's `done`. Agents: skip `done` tickets when looking for work.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.
