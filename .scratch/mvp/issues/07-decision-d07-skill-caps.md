# 07: Decision D-07: skill size caps and text-only resources

**What to build:** The Product Owner confirms or changes the proposed skill caps (32 KiB per skill, 96 KiB total rendered) and the text-only supporting resources rule (ADR-021). The outcome is recorded in the spec's open decisions.

**Blocked by:** None (can start immediately)

**Status:** ready-for-human

- [x] Decision recorded in the spec's open-decisions table (D-07) with date
- [x] If the caps change, ADR-021's consequences are noted accordingly
- [ ] Decision D-09 (Library caps, ADR-023) recorded with date: 16 KiB per prompt, `system` prompts counting toward the D-07 total, at most 32 tools per snapshot, at most 200 workbench-scope items per workbench

## Comments

- 2026-11-14: The Product Owner confirmed the proposed D-07 caps unchanged (32 KiB per skill, 96 KiB total rendered, text-only resources), in the overnight orchestration session. Recorded in the spec's open-decisions table. ADR-021 needs no change. **D-09 (Library caps) was not explicitly confirmed** and stays open; it is needed by ticket 30, not by ticket 13. Ticket 13 is unblocked by this decision.
