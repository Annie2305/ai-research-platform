# 18: Lineage for files and agent runs, plus chat attachments

**What to build:** Every agent read and write records lineage, chat attachments are committed as files and referenced by version, and the lineage API traces a file version back to the agent run and configuration snapshot that produced it (AR-10, AC-10 file parts).

**Blocked by:** 15 Unified File Storage tracer bullet

**Status:** ready-for-agent

- [ ] An agent-written file version links to its agent run and to every version that run read earlier
- [ ] Attachments are stored as workbench files and referenced by version in the transcript
- [ ] Lineage survives rename, move, delete and packing of the inputs
- [ ] Agent-run lineage includes the configuration snapshot
