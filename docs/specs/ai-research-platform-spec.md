# AI Research Platform — Formal Specification v0.4

| | |
|---|---|
| **Supersedes** | Specification v0.3 (revision 2), which superseded *Architecture & Technical Specification v0.2* |
| **Status** | **Signed off by the Product Owner on 2026-11-13 as the implementation baseline.** Later changes go through an ADR. Incorporates the resolution of the [v0.3 architecture review](../architecture/architecture-review.md) (R-01 to R-25) and owner decisions A to F (2026-11-13). |
| **Date** | 2026-11-13 |
| **ADRs** | [ADR-001 to ADR-024](../decisions/initial-adrs.md) |
| **Amendments since sign-off** | **ADR-023 (2026-11-14):** Library, scoped skills, tools and prompts, Domain Bundles. **ADR-024 (2026-11-21):** Platform-owned simulator interface and punderfill adapter. |
| **Architecture** | [Pi integration](../architecture/pi-integration.md) · [Component architecture](../architecture/component-architecture.md) · [Data model](../architecture/data-model.md) · [Security boundaries](../architecture/security-boundaries.md) |
| **Contracts** | [Platform API (OpenAPI)](../api/platform-api.openapi.yaml) · [Agent tools](../api/agent-tools.md) · [Simulator Service API (OpenAPI)](../api/simulator-service.openapi.yaml) |
| **Plans and traceability** | [Implementation plan](../implementation-plan.md) · [Review resolution](../architecture/review-resolution.md) · [v0.2 review findings](./v0.2-review-findings.md) |
| **Scope** | MVP (Phases 0–5) product and architecture requirements, acceptance criteria, and constraints on Phase 6 |

## How to read this document

Every requirement has a provenance tag:

| Tag | Meaning | Can implementation change it? |
|---|---|---|
| **[C]** | **Confirmed.** Stated in v0.2 and carried over with no change in meaning. | No. Needs owner approval. |
| **[D]** | **Decided.** Settled by the owner in a review round on 2026-11-13. | No. Needs owner approval. |
| **[P]** | **Proposed default.** Fills a gap and needs sign-off. Listed in the findings register or in the open decisions (§ Open decisions). | Yes, at sign-off. |

Where a requirement depends on Pi SDK behaviour, it says whether that behaviour was **verified** against the pinned `@earendil-works/*` 1.5.2 declarations or is an **assumption** with a named spike ([pi-integration.md §9](../architecture/pi-integration.md#9-assumptions-and-phase-0--phase-2-spikes)).

"Shall" means mandatory for the MVP unless a requirement says otherwise. Detailed designs live in the linked architecture and contract documents. This spec states the requirements and points to them, so the two don't drift.

### What changed in v0.4

- **Pi runtime pinned:** `pi-agent-core` and `pi-ai` 1.5.2. Session state is now the per-turn Pi transcript.
- **Agent configuration** is a single immutable snapshot.
- **Python analysis** (`run_python`) is a core MVP capability, running in a no-network CPU sandbox managed by a dedicated, credential-less Sandbox Manager under risk acceptance RA-01.
- **Content-origin isolation** for HTML and SVG is now mandatory, and the Result Viewer gains image preview (PNG, JPEG, SVG).
- **Other policies:** fail-fast context policy, redacted cross-workbench lineage, and a Simulator OpenAPI contract with service authentication.
- **Acceptance criteria:** AC-15 to AC-18 added; AC-01 to AC-14 tightened.

### Amended after sign-off (ADR-023, 2026-11-14)

- The catalogue becomes the **Library**: skills, tools and prompts in platform scope and workbench scope, plus **Domain Bundles** (for example `underfill`) that a workbench applies and customises.
- Users can author skills, prompts, `preset` tools and `script` tools in their own workbench. External connector tools stay out of scope.
- Changed: PR-2.1, PR-2.3, PR-2.4, AR-4.2, AR-4.4, AR-5.2, the Out of Scope list. Added: PR-2.5 to PR-2.10, AR-4.6, AR-4.7, AR-5.4, AC-19, AC-20, D-09.

---

## Problem Statement

Engineering and scientific researchers (the first are underfill process engineers) work with a scattered set of files, scripts, simulators and AI chat tools. When a simulation result or AI-generated file turns up, they usually can't say:

- exactly which input data produced it,
- which simulator version, parameters, code, model or prompt produced it, or
- who or what produced it, and when.

Different research programmes (such as CoWoS-AP6 and CoWoS-AP3) need different models, tools and domain knowledge, and their data must not leak between them. Sharing still needs to be possible when it's explicitly authorised. Researchers also need ad-hoc data analysis (Python) on their own files, without the analysis code being able to reach anything else.

On top of that, the company's S3 storage policy rejects objects smaller than 256 KB. That clashes with research data, which is mostly small CSV, Markdown and text files.

## Solution

A modular, multi-workbench agentic research platform. Each research programme gets an isolated **Workbench** containing:

- its own versioned file workspace,
- an AI chat agent, built on the Pi agent runtime (`pi-agent-core`), configured by an immutable snapshot of approved models, tools and skills,
- **sandboxed Python analysis.** The agent writes and runs code against authorised file versions in an ephemeral, no-network CPU sandbox, and the outputs come back as versioned files.
- access to scientific simulators, run as tracked asynchronous jobs on separate GPU infrastructure.

Every committed file version, agent run, tool execution, Python execution and simulation run gets a stable ID and an immutable provenance record. A user can trace any result back to its exact inputs, code, environment and configuration. Storage is handled by a Unified File Storage service that hides the physical layout. Small files are staged durably in PostgreSQL and packed into policy-compliant, per-workbench S3 objects in the background.

The first domain integration is the Underfill Simulator. In the MVP it's represented by a deterministic Mock Simulator implementing the same OpenAPI contract, and the platform core stays domain-independent.

---

## Glossary

Use these terms consistently in code, APIs, documentation and UI.

| Term | Definition |
|---|---|
| **Workbench** | The unit of isolation and ownership. It owns configuration, folders, files, sessions, jobs and domain knowledge, and has an immutable ID independent of its display name. ("Workspace" in v0.2 §1.1 means a workbench's file area.) |
| **Member** | A user with a role (`owner`, `editor` or `viewer`) in a workbench. |
| **Platform Admin** | A user who maintains the approved catalogue of models, tools and skills. [P] |
| **Folder / File** | Logical structure stored in PostgreSQL. A file has a stable ID that survives rename and move. |
| **File Version** | An immutable, numbered snapshot of a file's content, with a SHA-256 checksum and provenance. All lineage references file versions. |
| **Storage State** | Where a version's bytes physically live: `staged`, `packed` or `standalone`. Never exposed to users or tools. |
| **Staging** | Durable PostgreSQL storage for small-file bytes awaiting packing. [D] |
| **Pack** | An immutable S3 object holding many small file versions **from a single workbench**, meeting the minimum object size. [D] |
| **Standalone Object** | An S3 object holding one version at or above the size threshold. [D] |
| **Session** | A persistent chat conversation in one workbench, owned by its creator. |
| **Transcript** | The authoritative, append-only sequence of a session's Pi `AgentMessage`s (user, assistant, tool results, interruption notes), persisted per turn. [D] (ADR-013) |
| **Interrupted Turn** | A turn whose run ended (cancelled, failed or `worker_lost`) before `turn_end`. It's **repaired** before reuse. [D] |
| **Agent Configuration Snapshot** | An immutable, versioned record of model and provider reference, enabled tools and versions, enabled skills and versions, and agent parameters. Each run references exactly one. [D] (ADR-014) |
| **Agent Run** | One execution of the agent loop for one user message. |
| **Tool / Tool Execution** | A versioned platform capability the agent can call, and one invocation of it. |
| **Skill** | A versioned bundle of domain instructions (`SKILL.md` and text resources) whose `allowed-tools` are its required tools. Rendered by the platform. [D] (ADR-021) |
| **Library** | The place that holds every Library Item a workbench can use. It replaces "catalogue" for skills, tools and prompts. [D] (ADR-023) |
| **Library Item** | A versioned, immutable skill, tool, prompt or Domain Bundle, in **platform scope** (admin-registered, visible to all) or **workbench scope** (authored in one workbench, visible only there). [D] (ADR-023) |
| **Tool kind** | `builtin` (platform code), `preset` (a builtin tool plus fixed arguments) or `script` (Python run in the CPU sandbox). [D] (ADR-023) |
| **Prompt** | A versioned text item: `system` (rendered into the system prompt) or `message` (a template inserted into the chat input). [D] (ADR-023) |
| **Domain Bundle** | A versioned manifest of skill, tool and prompt versions plus default parameters for one domain. Applying it copies its references into a snapshot. Not the skill archive of ADR-021. [D] (ADR-023) |
| **Fork** | A workbench-scope copy of a Library Item, at version 1, recording `forked_from`. [D] (ADR-023) |
| **Job** | A durable record of a long-running task: `agent_run`, `simulation`, `python_execution`, `storage_pack` or `storage_gc`. |
| **Python Execution** (Sandbox Execution) | One `run_python` invocation's execution in the CPU sandbox. Records code, environment, limits, inputs and outputs. [D] (ADR-015) |
| **Sandbox Manager** | A dedicated, credential-less service that alone controls the container runtime, stages files into sandboxes and collects outputs. [D] (ADR-016) |
| **CPU pool / GPU pool** | Logical execution pools. Python sandboxes run only on the CPU pool, and simulator workers only on the GPU pool. In the MVP, the CPU pool is the Compose host. [D] |
| **Content Origin** | A separate origin, with no cookies, that serves previews of active or binary content (HTML, SVG, PNG, JPEG) under a sandbox CSP. [D] (ADR-017) |
| **Simulation Run** | The record of one simulator execution: simulator version, inputs, parameters and outputs. |
| **Simulator Service / Simulator Worker** | The OpenAPI-defined simulator API the platform calls, and the GPU (Python, JAX, CUDA) backend behind it, which the platform never addresses. [D] |
| **Lineage Edge** | A typed, immutable relation (effect → cause) between two entities. |
| **Redacted Reference** | A lineage node the caller isn't authorised to read. It shows only the entity type and an opaque per-viewer key. [D] (ADR-020) |
| **Resource Grant** | An explicit, revocable read-only permission on a file or folder for a user or workbench. |

---

## User Stories

### Workbenches and membership
1. As a researcher, I want to create a workbench for my research programme, so that its files, chats and jobs are kept separate from other programmes.
2. As a workbench owner, I want to rename a workbench without breaking links, lineage or grants, so that names can change as projects evolve.
3. As a researcher, I want to switch between the workbenches I'm a member of from the top navigation, so that I can move between programmes quickly.
4. As a researcher, I want workbenches I'm not a member of to be invisible to me, so that confidential programmes stay confidential.
5. As a workbench owner, I want to add members and assign them roles, so that I control who can read, edit and run agents.
6. As a workbench owner, I want to change or remove a member's role, so that access follows people when they join or leave a project.
7. As a workbench owner, I want to configure workbench settings, so that the workbench behaves correctly for its domain.

### Agent configuration
8. As a platform admin, I want to register approved LLM providers and models with credentials stored in a secret manager, so that workbenches can only use vetted models and never see the credentials.
9. As a workbench owner, I want to choose this workbench's model from the approved catalogue, so that each programme can use the model that suits it.
10. As a workbench owner, I want to enable or disable individual tools for my workbench, so that the agent can only do what this programme allows.
11. As a workbench owner, I want to enable specific versions of approved skills, so that the agent gets domain knowledge reproducibly.
12. As a workbench owner, I want enabling a skill to fail when the tools it needs aren't enabled, so that I never end up with a broken configuration.
13. As a researcher, I want every agent run to record the exact configuration snapshot it used, so that I can tell how a past answer was produced.

### Library (ADR-023)
13a. As a workbench owner, I want to apply a ready-made Domain Bundle such as underfill, so that the agent has that domain's skills, tools and prompts without me assembling them.
13b. As a workbench owner, I want to customise what a bundle gave me, so that the workbench fits my programme.
13c. As a researcher, I want to write my own skills and prompts in my workbench, so that the agent follows my team's methods.
13d. As a researcher, I want to save a parameter preset or a Python script as a tool, so that the agent can repeat a known analysis reliably.
13e. As a researcher, I want reusable message templates, so that I don't retype common requests.

### Chat
14. As a researcher, I want to send a natural-language message and see the response stream in, so that I get feedback without waiting for the whole answer.
15. As a researcher, I want to see each tool call the agent makes, along with its status and result, so that I understand what the agent is doing to my data.
16. As a researcher, I want to stop an agent run that's in progress, including any Python code it's running, so that I can stop wrong or expensive work.
17. As a researcher, I want to reference existing workbench files in a message, so that the agent works on exactly the version I mean.
18. As a researcher, I want to attach a file from my computer to a message, so that it's stored in the workbench and the agent can use it.
19. As a researcher, I want to list and reopen my previous chat sessions and continue them with full history, including tool calls and results, so that long investigations survive across days.
20. As a researcher, I want the live stream to recover after a dropped connection or a page reload, and I want closing my browser not to stop the agent, so that long runs survive interruptions.
21. As a researcher, I want clear errors when the model, a tool or a permission check fails, or when the conversation is too long for the model, so that I know what to do next.
22. As a researcher, I want links in the chat to files, Python executions and simulation runs the agent produced, so that I can open them straight away.
23. As a researcher, I want to see the history of agent runs in a session, so that I can audit what happened.

### File Explorer
24. As a researcher, I want to browse my workbench's folders and files in a tree, so that I can find my data.
25. As a researcher, I want to upload files and folders, so that I can bring my data into the platform.
26. As a researcher, I want to download any file version I'm allowed to read, so that I can use it in external tools.
27. As a researcher, I want to create, rename, move and copy files and folders, so that I can organise my work.
28. As a researcher, I want to delete files without destroying the lineage of results that used them, so that provenance stays intact.
29. As a researcher, I want to view a file's version history, so that I can see how it changed and who or what changed it.
30. As a researcher, I want to restore an old version as a new version, so that I can undo changes without rewriting history.
31. As a researcher, I want files the agent and my Python analyses generate to appear in the explorer automatically, so that I don't have to refresh or hunt for them.
32. As a researcher, I want simulator outputs to appear in the explorer automatically, so that I can inspect results as soon as they exist.
33. As a researcher, I want to search my workbench's files by name and path, so that I can find files quickly.
34. As a researcher, I want to see resources other workbenches have shared with me, kept separate from my own files, so that ownership is always clear.

### Result Viewer
35. As a researcher, I want to preview PDFs, so that I can read reports and papers in place.
36. As a researcher, I want to view and edit CSV files in a grid, with paging for large files, so that I can inspect and correct data.
37. As a researcher, I want to preview and edit Markdown and plain text, so that I can write notes and recipes.
38. As a researcher, I want HTML reports to render statically in a sandbox (scripts disabled), and to edit their source, so that I can view generated reports safely.
39. As a researcher, I want several documents open in tabs, so that I can compare files.
40. As a researcher, I want saving an edit to create a new file version, and to be warned if someone else saved first, so that no edit is silently lost.
41. As a researcher, I want each open document to show its version and provenance (who or what created it, from which run or execution), so that I can judge whether to trust it.
42. As a researcher, I want to make the viewer fullscreen and to resize or collapse every panel, so that I can focus on the data.
43. As a researcher, I want files that are too large to preview to offer a download instead of freezing my browser, so that the UI stays responsive.
44. As a researcher, I want to preview PNG and JPEG plots and SVG figures that my analyses produce, so that I can inspect results without downloading them. [D]

### Python analysis [D]
45. As a researcher, I want the agent to write and run Python analysis code on authorised file versions, so that I can analyse data in natural language.
46. As a researcher, I want the generated CSV, PNG and Markdown outputs, and the execution log, saved as versioned workbench files, so that I can preview, share and reuse them.
47. As a researcher, I want to see the exact code, environment and inputs behind every analysis output, so that analyses are reproducible.
48. As a researcher, I want a clear failure when my analysis times out, runs out of memory or produces too much output, so that I can adjust it.
49. As a security officer, I want analysis code to run with no network, no credentials and no access to platform services, on CPU resources only, so that a malicious or confused agent can't exfiltrate data or attack the platform.

### Simulation
50. As a researcher, I want to ask the agent to run an underfill simulation on specific input files, so that I don't have to operate the simulator by hand.
51. As a researcher, I want simulations to run against frozen input versions, so that later edits never change what a run used.
52. As a researcher, I want to see a simulation's status and progress while it runs, so that I know when results will be ready.
53. As a researcher, I want to cancel a running simulation, so that I don't waste GPU time on a mistake.
54. As a researcher, I want simulation outputs stored as normal workbench files, so that I can view, share and reuse them.
55. As a researcher, I want a failed simulation to report a clear structured error, so that I can correct the inputs or parameters.

### Traceability
56. As a researcher, I want to trace any simulation output back to its exact input file versions and their hashes, the simulator version, the parameters, the tool execution and the agent run, so that results are reproducible and auditable.
57. As a researcher, I want to trace any Python output back to the code, environment, job, input versions, tool execution, agent run and configuration snapshot, so that analyses are reproducible. [D]
58. As a researcher, I want to trace an agent-generated file back to the agent run that produced it and the file versions that run read, so that I know what an AI-generated recipe was based on.
59. As a researcher, I want to see everything that used a given file version, so that I can assess the impact of a bad input.
60. As a researcher, I want lineage to stay correct after files are renamed, moved, deleted or re-packed, so that provenance never breaks.
61. As a workbench owner, I want lineage that crosses into another workbench to reveal only that a dependency exists, not its name, path, content or checksum, so that sharing never leaks more than was granted. [D]

### Sharing
62. As a workbench owner, I want to share a file or folder with a specific user or another workbench, so that teams can collaborate without merging workbenches.
63. As a researcher in a grantee workbench, I want my agent to be able to read shared resources and use them in analyses and simulations, so that I can build on shared data.
64. As a workbench owner, I want to revoke a grant and have access stop immediately everywhere, including agent tools, Python inputs, search, previews and download links, so that revocation is trustworthy.
65. As a workbench owner, I want shared files to keep their original ownership and provenance, so that sharing never transfers or obscures authorship.

### Storage and operations
66. As a researcher, I want a small file to be readable as soon as I save it, so that the storage policy never slows me down.
67. As an operator, I want small files packed into S3 objects that meet the minimum object size and never mix workbenches, so that the platform follows company storage policy and keeps workbench content physically separate.
68. As an operator, I want no committed version to be lost if a service crashes during packing, so that the platform never loses data silently.
69. As an operator, I want metrics and alerts for staging backlog size and age, so that I can act before staging capacity or the retention SLA is breached.
70. As an operator, I want corrupted content to be detected on read, so that bad data is never served silently.
71. As an operator, I want every API request to carry a request ID through logs, workers, tools, sandbox and simulator calls, so that I can diagnose incidents.
72. As a security officer, I want privileged actions recorded in an append-only audit log, so that access and configuration changes are accountable.
73. As a security officer, I want every accepted security risk recorded with an owner, controls, an expiry and closure criteria, so that development exceptions never silently reach production. [D]
74. As a developer, I want the whole MVP to start with Docker Compose using synthetic data and local credentials, so that I can develop and test without enterprise infrastructure.
75. As a developer, I want the platform to be configured entirely through environment variables and to avoid host-path dependencies, so that it moves to enterprise Kubernetes unchanged.
76. As a simulator developer, I want a published OpenAPI Simulator Service contract with contract tests, so that the real JAX/CUDA simulator can replace the mock without platform changes.

---

## Product Requirements

### PR-1 Workbenches
- **PR-1.1** [C] Users can create and rename workbenches, switch between authorised ones, configure settings, and manage members and permissions.
- **PR-1.2** [C] Workbench IDs are immutable and independent of display names.
- **PR-1.3** [C] A workbench owns its configuration, files, sessions, jobs and domain knowledge.
- **PR-1.4** [D] Workbench roles are **owner**, **editor** and **viewer**, enforced on the server, including agent tool access (ADR-007).

  | Capability | Owner | Editor | Viewer |
  |---|---|---|---|
  | Read files, versions, lineage | ✓ | ✓ | ✓ |
  | Create, edit, move, copy, delete, restore files and folders | ✓ | ✓ | — |
  | Create sessions and run the agent (including `run_python`) | ✓ | ✓ | — |
  | Submit and cancel simulations and jobs | ✓ | ✓ | — |
  | Rename the workbench, edit settings, save agent configuration snapshots | ✓ | — | — |
  | Manage members, create and revoke grants | ✓ | — | — |

- **PR-1.5** [P] A workbench always has at least one owner (`last_owner` error).
- **PR-1.6** [P] Platform Admin is a platform-level role that manages the catalogue and has no implicit access to workbench data.

### PR-2 Agent configuration
- **PR-2.1** [C] Workbenches use only *approved* models, tools and skills. [P] Platform Admins maintain the model catalogue and the platform scope of the Library. [D] Workbench-scope Library Items are authored by that workbench's owners and editors (ADR-023). Provider credentials live in the secret store and never reach an API response, the frontend, the LLM context, a sandbox or a simulator.
- **PR-2.2** [C] Each workbench independently selects its model, enabled tools and enabled skill versions.
- **PR-2.3** [D] Configuration is a single **immutable Agent Configuration Snapshot**: model and provider reference, enabled tools and versions, enabled skills and versions, enabled prompts and versions, the Domain Bundles it was built from (ADR-023), and agent parameters. Saving creates a new version (`If-Match`). Every agent run references the exact snapshot version it used (ADR-014).
- **PR-2.4** [P] Saving a snapshot is rejected (`config_invalid`) when a skill's required tools (its `allowed-tools`) aren't enabled, a model isn't approved, a tool version is unknown, or skill size caps are exceeded.
- **PR-2.5** [D] The **Library** holds skills, tools, prompts and Domain Bundles as versioned, immutable Library Items in platform scope or workbench scope. A workbench sees platform-scope items and its own. Another workbench's items are `not_found` (ADR-023).
- **PR-2.6** [D] A workbench owner can **apply** a Domain Bundle. Applying copies the bundle's references into a draft snapshot that the owner can edit before saving. The saved snapshot records the bundle, its version, and whether it was customised. A newer bundle version never changes a workbench until an owner applies it.
- **PR-2.7** [D] Owners and editors can create, version, fork and withdraw workbench-scope skills, prompts, `preset` tools and `script` tools. Only a saved snapshot makes an item available to the agent.
- **PR-2.8** [D] Prompts are `system` (rendered into the system prompt) or `message` (a template with named variables, inserted into the chat input).
- **PR-2.9** [D] Snapshot validation also rejects (`config_invalid`): a reference to an item the workbench can't see, duplicate tool names or a name shadowing a builtin tool, a `preset` whose base tool version isn't approved, and exceeded Library caps (D-09). Defaults are 8 KiB UTF-8 per `system`/`message` prompt, 32 enabled tool definitions per snapshot, and 100 distinct workbench-scope item identities across skills, tools, prompts and bundles. Revisions do not add identities; forks do, and withdrawn identities still count. Platform references do not count toward the workbench quota. Caps are platform-admin settings; exceeding them never truncates content or rewrites existing snapshots (ADR-023).
- **PR-2.10** [D] The MVP ships a platform-scope `underfill` Domain Bundle as seeded data.

### PR-3 AI Chat
- **PR-3.1** [C] Streams responses, persists sessions, shows tool execution status and results, supports cancel, supports file references and attachments, applies workbench-specific configuration, handles errors, keeps execution history, and links to generated files, Python executions and simulation runs.
- **PR-3.2** [P] A session belongs to its creator and is visible only to that user.
- **PR-3.3** [D] A session has at most one active agent run (`run_active`) (ADR-022).
- **PR-3.4** [P] File references point to specific file versions. Attachments are committed as workbench files first (from Phase 3).
- **PR-3.5** [D] Resume means two things:
  - (a) reopening a session and continuing it from its complete persisted transcript, including tool calls, tool results and repaired interrupted turns (ADR-013), and
  - (b) reconnecting to a live run stream via event cursors (ADR-008).
- **PR-3.5a** [D] A browser disconnect never cancels a run. Only an explicit cancel request does.
- **PR-3.6** [D] Cancelling a run:
  - stops further model calls and tool calls,
  - cancels in-flight `run_python` executions (no outputs committed),
  - leaves already-submitted simulations running unless the user chooses to stop them too (decision D-06): when the run has active simulations, the cancel asks the user, and the default is to keep them running,
  - ends in `cancelled`, and
  - repairs the interrupted turn.

  Anything committed before cancellation stays committed and traceable.
- **PR-3.7** [P] Token usage is recorded per run and shown as context usage per session.
- **PR-3.8** [D] **Context window: fail fast.** A message that would exceed the model's context window is rejected with `context_exceeded`. A provider overflow during a run fails the run with `context_exceeded`. There's no truncation or compaction in the MVP (ADR-019).

### PR-4 Result Viewer
- **PR-4.1** [C][D] Supported formats. The v0.2 rows are [C]. The image rows were added by owner decision on 2026-11-13 [D].

  | Format | Preview | Edit | Rendering (ADR-017) |
  |---|---|---|---|
  | PDF | Yes | No (initially) | PDF.js in the app, document scripting disabled |
  | CSV | Yes (paged grid) | Yes | Text only |
  | Markdown | Yes | Yes | Raw HTML disabled, sanitised, no remote images |
  | HTML | Sandboxed, static | Source editing | Content origin, `<iframe sandbox="">`, scripts disabled |
  | TXT | Yes | Yes | Text only |
  | **PNG, JPEG** [D] | Yes | No | Content origin `<img>`, after a magic-byte check |
  | **SVG** [D] | Sandboxed, static | No | Content origin, `<iframe sandbox="">`, scripts disabled. Never inlined. |

- **PR-4.2** [C] Supports multiple tabs and saving as a new version, opens files from the explorer or agent output, shows version and provenance, and enforces size limits with streaming or paging.
- **PR-4.3** [C][D] Uploaded or generated content never runs with application privileges.
  - **JavaScript is disabled** in HTML and SVG (ADR-010).
  - **Content-origin isolation and safe downloads are mandatory** (ADR-017): the API origin serves bytes only as attachments, and active content renders only from the content origin.
  - Enabling scripts requires a separate security review.
- **PR-4.4** [P] Saving uses optimistic concurrency (`version_conflict`).
- **PR-4.5** [P] Preview and edit size limits are configurable per format. Above the limit, download only.
- **PR-4.6** [P] Other types can be stored and downloaded, but not previewed.

### PR-5 File Explorer
- **PR-5.1** [C] Supports upload and download; create; rename, move, copy and delete; edit; history; restore as a new version; automatic display of AI-generated, Python and simulator outputs; and sharing.
- **PR-5.2** [C] Logical folders in PostgreSQL are authoritative. S3 prefixes never define structure.
- **PR-5.3** [P] Rename and move are metadata-only and keep the same file ID.
- **PR-5.4** [P] Copy creates a new file with a `copied_from` edge. A cross-workbench copy rewrites the bytes into the destination workbench (ADR-004).
- **PR-5.5** [P] Delete moves the file or folder to its workbench's Trash, where it can be restored with its versions and lineage for 30 days. After that it is purged automatically and permanently, with every version and its stored bytes (Product Owner, 2026-12-12; HC-06). Lineage edges and audit events keep their IDs.
- **PR-5.6** [P] Names are unique among non-deleted siblings.
- **PR-5.7** [P] The explorer updates through the per-workbench event stream.
- **PR-5.8** [P] Search matches name and path only.
- **PR-5.9** [P] Shared resources appear in a separate read-only section.

### PR-6 Layout
- **PR-6.1** [C] Resizable three-column layout: File Explorer on the left (20%), Result Viewer in the centre (45%), AI Chat on the right (35%). The Workbench Switcher is in the top navigation. Every panel can be resized and collapsed, and the viewer supports fullscreen.
- **PR-6.2** [P] Panel layout is remembered per user in the browser.

### PR-7 Simulation
- **PR-7.1** [C] The first domain integration is the Underfill Simulator. The MVP uses a Mock Simulator.
- **PR-7.2** [C] Simulation requests reference immutable input versions.
- **PR-7.3** [C] Users and agents can submit, monitor, get results and cancel.
- **PR-7.4** [P] Submission is through the agent or the API. There's no direct-submission UI form in the MVP.
- **PR-7.5** [D] Simulation tools remain **asynchronous**. Simulation workloads never run in the Python sandbox (ADR-018).

### PR-8 Python analysis [D] (ADR-015, ADR-016)
- **PR-8.1** [D] General-purpose Python analysis is a **core MVP capability**, delivered by the `run_python` tool. It replaces `run_code` (ADR-002 superseded in part).
- **PR-8.2** [D] `run_python` **waits for completion from the agent's point of view**, while executing as an **asynchronous Job** internally. It returns output, log and artefact references. Tool timeout and job timeout are explicit, and the tool timeout is always greater ([agent-tools.md](../api/agent-tools.md#run_python)). Cancellation propagates from the agent to the job. Asynchronous status and result tools may be added later, but not in the MVP.
- **PR-8.3** [D] Inputs are explicit, authorised, **immutable file versions**, staged read-only. Outputs written to `/output` are validated outside the sandbox and committed as new file versions in the caller's workbench, together with the execution log.
- **PR-8.4** [D] The code is recorded on the internal execution record (`code_text`, `code_sha256`), not as a workbench file. It's readable through the Python execution API and lineage by authorised users (owner decision, 2026-11-13).
- **PR-8.5** [P] Runtime: one Python image, referenced by digest, with a fixed scientific package set (decision D-04). The image digest, Python version and package-manifest hash are recorded on every execution. Nothing can be installed at runtime.
- **PR-8.6** [P] Limits, timeouts and the output allowlist use the defaults in [agent-tools.md](../api/agent-tools.md#run_python) (decisions D-03, D-05). `run_python` is enabled per workbench through the configuration snapshot.

### PR-9 Sharing
- **PR-9.1** [C] Resources are private by default. Sharing requires an explicit grant. Shared files keep their original ownership and provenance. Revocation blocks future access without deleting anything. Authorisation is enforced on every path: API, agent tools, Python inputs, search, previews, download links and lineage.
- **PR-9.2** [D] Only **files** and **folders** can be granted. Folder grants cover current and future descendants (ADR-009).
- **PR-9.3** [P] Grantees are a user or a workbench (findings F-56).
- **PR-9.4** [D] Sharing is **read-only**: preview, download, use as a simulation or Python input, and lineage. There's no cross-workbench write.
- **PR-9.5** [P] Only owners of the resource's workbench can grant or revoke (F-56).
- **PR-9.6** [P] After revocation, lineage records stay but the revoked nodes become **redacted references**. Derived copies stay with the grantee (F-56).
- **PR-9.7** [D] Revocation takes effect at the **next access check**. [P] Authorisation is never cached across requests. Download and preview tokens re-authorise on every use. Jobs (simulation and Python) re-check inputs when execution starts (`access_revoked`).
- **PR-9.8** [D] Sharing is purely logical and never moves, copies or repacks storage.

---

## Architecture Requirements

### Confirmed architecture principles (v0.2)
- **AP-01 Modular Architecture** [C]: A modular-monolith backend, with separately deployable workers and simulator services.
- **AP-02 Pi Agent as Core Runtime** [C]: Pi for agent execution, tool calling, context handling and model interaction, through supported interfaces only. **[D] Clarified by ADR-012: the minimal `pi-agent-core` and `pi-ai` packages.**
- **AP-03 Workbench Isolation** [C]
- **AP-04 Unified File Access** [C]
- **AP-05 Immutable Traceability** [C]
- **AP-06 Deployment Portability** [C]
- **AP-07 Security by Default** [C]

### AR-1 Technology stack [C][D]
- **Confirmed stack [C]:**
  - Frontend: Next.js, React, TypeScript, Tailwind CSS, shadcn/ui.
  - Backend API: Node.js and TypeScript.
  - Agent execution: dedicated TypeScript workers.
  - Job queue: BullMQ and Redis.
  - Sandbox: isolated containers.
  - Simulator integration: REST and Python.
  - Data: PostgreSQL and S3-compatible object storage, with a TypeScript storage adapter.
  - Deployment: Docker Compose locally, Kubernetes in production.
  - Observability: structured logs and OpenTelemetry.
  - Authentication: local dev auth, enterprise SSO in production.
- **Agent runtime [D]:** `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai` and `@earendil-works/pi-schema`, all **exactly 1.5.2** (MIT, verified 2026-11-13). `pi-coding-agent` and `pi-durable` are excluded (ADR-012).

### AR-2 Process topology
- **AR-2.1** [C][D] Deployables: web, api (with a second **content-origin listener** [D]), agent-worker, job-worker, **sandbox-manager** [D], postgres, redis, S3-compatible storage, and mock-simulator. Networks and credentials are in [component-architecture.md §3](../architecture/component-architecture.md#3-deployment-view-docker-compose-mvp) and [security-boundaries.md §3](../architecture/security-boundaries.md#3-network-and-process-boundaries). There are no other services.
- **AR-2.2** [D] Redis/BullMQ and the agent-worker arrive in Phase 2. The API never runs the agent loop (ADR-001).
- **AR-2.3** [D] Event transport (ADR-008, unchanged): Redis Streams from the worker to the API, SSE to the browser, event cursors with `Last-Event-ID` replay, `cursor_expired` fallback, no token deltas in PostgreSQL, and a disconnect never cancels a run.
- **AR-2.3a** [D] **Authoritative session state is the per-turn Pi transcript in PostgreSQL** (ADR-013, superseding ADR-008's "completed messages"). Run status, tool executions and the transcript are persisted. Token deltas aren't.
- **AR-2.3b** [P] Replay rules (F-53): a stream is kept for the life of the run plus a grace period; delivery is at-least-once with stable IDs.
- **AR-2.4** [C] Redis is never the system of record.
- **AR-2.5** [D] **Execution pools.** Python sandboxes run only on the CPU pool, and simulator workers only on the GPU pool. In the MVP the CPU pool is the Compose host, and the mock simulator needs no GPU.

### AR-3 Agent runtime (Pi integration) — see [pi-integration.md](../architecture/pi-integration.md)
- **AR-3.1** [C][D] Pi is used only through its public API. **Only the `agent-runtime` module imports Pi**, enforced by lint (ADR-012).
- **AR-3.2** [D] The platform owns tool registration, permissions, session persistence, skills and configuration.
- **AR-3.3** [C][D] Permissions are enforced before any tool or data access, independently of the LLM, through Pi's `beforeToolCall` hook (verified) **and** again inside each tool (security-boundaries I-2).
- **AR-3.4** [D] Only platform-registered tools exist. `pi-agent-core` has no built-in tools (verified). A test asserts the exact 8-tool allowlist.
- **AR-3.5** [P] The agent acts on behalf of the requesting user. Its identity is verified at run start (`identity_mismatch`).
- **AR-3.6** [D] Model access goes through a per-run `streamFn` (verified as required). Tests use a scripted `streamFn` built on pi-ai's `createAssistantMessageEventStream` (verified). `setDefaultStreamFn` is never called.
- **AR-3.7** [P] Tool results are size-bounded (default 64 KiB).
- **AR-3.8** [D] One `Agent` instance per run. `toolExecution: "sequential"`. Side-effecting tools declare `replay: "never"` (verified field).
- **AR-3.9** [D] Provider attribution (`identity`) comes from the required configuration value `AGENT_PROVIDER_ATTRIBUTION`, which has no implicit default. Compose and CI use `none`. The production value is open decision D-01.
- **AR-3.10** [D] Session persistence and recovery follow ADR-013: provisional assistant entries at `message_end`, a turn committed at `turn_end` (verified payload `{ message, toolResults }`), and idempotent repair of interrupted turns before reuse.
- **AR-3.11** [D] Context policy: admission check plus runtime detection with pi-ai's `isContextOverflow` (verified export) (ADR-019). D-09 additionally checks the complete rendered system and exposed tool descriptions/schemas at snapshot save and at first send or configuration change: fixed input tokens plus the configured output reserve must be at most 50% of the selected model context. Use model token counting when available; otherwise conservatively estimate one token per UTF-8 byte, acknowledging possible over-rejection. Expanded message templates and subsequent conversation/tool results remain subject to the full-window admission and runtime checks; no truncation or compaction.
- **AR-3.12** [D] Runtime assumptions S-1a to S-1d are verified in Phase 2 before the agent-worker is accepted.

### AR-4 Tool registry — see [agent-tools.md](../api/agent-tools.md)
- **AR-4.1** [C] Tool definitions include: ID and version, name and description, input and output schemas, handler, required permissions, timeout and limits, workbench availability, and audit metadata.
- **AR-4.2** [C][D] The MVP **builtin** tools (ADR-023) are exactly `list_files`, `read_file`, `write_file`, `search_files`, `run_simulation`, `get_simulation_status`, `get_simulation_results` [C], and **`run_python`** [D].
- **AR-4.3** [C] Every invocation validates input and permissions independently of the LLM, and writes a `tool_executions` row.
- **AR-4.4** [P] Builtin tools are defined in code, versioned, and seeded into `tool_definitions`. [D] `preset` and `script` tools are defined as data (ADR-023).
- **AR-4.5** [D] There are two execution patterns:
  - **synchronous-await over a job** (`run_python`), where tool timeout > job timeout, and
  - **asynchronous submit plus poll** (simulation).

  Both use the same job model.
- **AR-4.6** [D] The set of tool **handlers** in platform code is closed: the 8 builtin handlers, one `preset` dispatcher and one `script` dispatcher. A `preset` validates the call against its own schema, merges its fixed arguments (fixed values win), and invokes the base builtin handler with that tool's full authorisation. Presets don't chain (ADR-023).
- **AR-4.7** [D] A `script` tool runs as a `python_execution` job through the same path as `run_python`, with the call's arguments staged as a file and its file parameters staged as inputs. Script code never runs in a platform process.

### AR-5 Skill registry (ADR-021)
- **AR-5.1** [C] Skills are reusable and versioned, each with SKILL.md, optional resources, required tools and access permissions. Workbenches enable approved skills independently.
- **AR-5.2** [P] Platform Admins register immutable platform-scope skill versions from version-controlled bundles. [D] Owners and editors author workbench-scope skill versions through the API (ADR-023).
- **AR-5.3** [D] **The platform renders skills.** Enabled skill versions in the snapshot are rendered in full into the system prompt. `allowed-tools` is the required-tools list. The D-07 per-skill cap is 32 KiB. The D-09 default total is 96 KiB for the complete rendered system prompt (AR-5.4); both are enforced when a snapshot is saved. Supporting resources are text-only in the MVP. Pi's directory-based skill loader isn't used.
- **AR-5.4** [D] System prompt order: platform base prompt, enabled skills, enabled `system` prompts, then `workbench_prompt`. The complete rendered system text, including the base prompt, skills and text resources, enabled `system` prompts, `workbench_prompt` and rendering wrappers, counts toward the 96 KiB default total (D-09, ADR-023).

### AR-6 Job manager
- **AR-6.1** [C] Durable jobs. States: `queued → running → succeeded | failed | cancelled`.
- **AR-6.2** [C] ID and workbench ID, progress, retry policy, timeout, cancellation where supported, idempotent submission, crash recovery, persistent output references.
- **AR-6.3** [P] A timeout means `failed`/`timeout`. Cancelling a queued job goes straight to `cancelled`. A running cancel is confirmed by the executor. `not_cancellable` is rejected. Terminal states are final.
- **AR-6.4** [P] Only transient infrastructure failures are retried. Outputs are committed only by the successful attempt.
- **AR-6.5** [P] Lease or heartbeat recovery. Output commits are idempotent.
- **AR-6.5a** [P] Agent runs are never auto-retried. Lease expiry means `failed`/`worker_lost`. Recovery also cancels the run's non-terminal `python_execution` jobs (F-54).
- **AR-6.5b** [P] `python_execution` jobs are never auto-retried. `sandbox_lost` and `worker_lost` are terminal.
- **AR-6.6** [D] Job types: `agent_run`, `simulation`, `python_execution`, `storage_pack`, `storage_gc`.
- **AR-6.7** [D] Cancellation is authoritative in PostgreSQL (`cancel_requested_at`), with Redis pub/sub as an accelerator and polling as a fallback (ADR-022).

### AR-7 CPU sandbox and Sandbox Manager [C][D] — see [security-boundaries.md §4](../architecture/security-boundaries.md#4-cpu-sandbox-boundary-adr-016)
- **AR-7.1** [C][D] Per-execution, ephemeral isolation with CPU, memory, disk, **process** and execution-time limits; no privileged host access; no secrets; scoped file access; logs and cleanup.
- **AR-7.2** [C][D] The sandbox has **no** direct access to the database, object storage, Redis or internal APIs, and **no** application credentials.
- **AR-7.3** [D] **No network ingress or egress**, and no allowlist mechanism. This replaces the v0.3 [P] allowlist.
- **AR-7.4** [D] **The Sandbox Manager is a dedicated container**, separate from the agent-worker and job-worker even in Compose. It's the only holder of the container runtime socket, and it holds no DB, S3, Redis, LLM or application credentials.
- **AR-7.5** [D] **Trusted staging and collection:**
  1. the job-worker authorises and reads the inputs;
  2. the Sandbox Manager stages them read-only through mounts it controls;
  3. Python runs without a network;
  4. outputs go to a quota-limited directory;
  5. the Sandbox Manager validates structure, and the job-worker validates content;
  6. the job-worker commits through Unified File Storage with lineage;
  7. the sandbox is destroyed.
- **AR-7.6** [D] Least-privilege containers: non-root, all capabilities dropped, no-new-privileges, read-only root filesystem, seccomp, image referenced by digest, no runtime socket or host mounts.
- **AR-7.7** [D] **RA-01**: the Compose runtime socket is accepted only as a conditional, time-bounded MVP development risk, with controls C1–C8. **The production sandbox runtime is not approved.** IT approval and re-running the sandbox security acceptance tests on the production runtime are Phase 6 gates ([security-boundaries.md §8](../architecture/security-boundaries.md#8-risk-acceptance-register)).

### AR-8 Unified File Storage
- **AR-8.1** [C] Storage is transparent to users, agents, tools, sandboxes and simulators, fully traceable, and policy-compliant.
- **AR-8.2** [C] S3 objects are at least the configurable minimum (assumed 256 KB), with a safety margin. Compression is optional [C] and disabled in the MVP [P] (R-11). Size is checked on the final bytes.
- **AR-8.3** [D] PostgreSQL BYTEA staging, committed with the version metadata in one transaction (ADR-003).
- **AR-8.4** [D] Large files skip staging and are verified as standalone objects before commit.
- **AR-8.5** [C] Immutable packs and a pack index: pack ID, key, version IDs, offsets, compression metadata, checksums, status.
- **AR-8.6** [C][D] Packs are uploaded only once they meet the size policy. Staged bytes are deleted only after the upload is verified **and** the metadata transition has committed. [P] Deletion is a separate, idempotent cleanup step (R-11).
- **AR-8.7** to **AR-8.9** [D] Staging capacity limits, backlog and age monitoring, and the retention SLA with a policy-approved fallback (F-05, F-51 open).
- **AR-8.10** [C] Reads authorise, resolve, locate, verify and return the original bytes. Ranged GETs are used for packed entries.
- **AR-8.11** [C] A write succeeds only once the content is durably recoverable.
- **AR-8.12** [C] Failure handling: retries, orphan detection, transition recovery, checksum verification, no duplicate versions, safe GC.
- **AR-8.13** [D] The storage adapter is replaceable.
- **AR-8.14** [D] Packs are isolated per workbench, enforced by composite foreign keys (ADR-004). Every storage object, pack or standalone, records its workbench [P] (R-13).
- **AR-8.15** [C] Lineage never depends on S3 keys.
- **AR-8.16** [P] SHA-256 over the original bytes.
- **AR-8.17** [C][P] Staging technology approval and PostgreSQL PITR are production requirements.
- **AR-8.18** [P] Version numbers are allocated under a row lock per file. Concurrent writers get consecutive versions (R-12).

### AR-9 Data model — see [data-model.md](../architecture/data-model.md)
- **AR-9.1** [C] PostgreSQL is authoritative. Stable IDs, foreign keys, uniqueness constraints, workbench-scoped authorisation, versioned migrations.
- **AR-9.2** [C][D] The v0.2 core tables are kept, except that `agent_configs`, `tool_configs` and `skill_configs` are **replaced by `agent_config_versions`** (ADR-014), and `messages` becomes a **view** over `session_transcript_entries` (ADR-013).
- **AR-9.3** [D] New tables: `agent_config_versions`, `session_transcript_entries`, `model_catalog_entries` (with a complete pi-ai `Model`), `tool_definitions`, `skills`, `staged_blobs`, `standalone_entries`, `sandbox_executions`, `sandbox_execution_inputs`, `simulation_run_inputs`, `idempotency_keys`, `access_tokens`. Columns and constraints are in data-model.md.
- **AR-9.4** [D] One active run per session is a partial unique index. Transactions that must be atomic are listed in data-model.md §9.

### AR-10 Traceability
- **AR-10.1** [C] Required relationships: Agent Run → Tool Executions; Agent Run → Input File Versions; Tool Execution → Simulation Run; Simulation Run → Input and Output File Versions; Generated Recipe → Source Data and Agent Run.
- **AR-10.2** [C] Each simulation records the simulator version, input versions and hashes, parameters, job ID, status and timestamps, output versions, and agent and user IDs.
- **AR-10.3** [P] "Generated Recipe" is generalised to any agent-generated file version (`generated_by` and `derived_from`) (F-15).
- **AR-10.4** [D] **Python lineage.** Tool execution `invoked` Python execution, which records code SHA-256, image digest, Python version, package-manifest hash, limits and job ID. The Python execution `used` its input versions (with hashes). Output and log versions are `generated_by` the Python execution. The agent run is `configured_by` its snapshot.
- **AR-10.5** [D] The closed edge set is listed in data-model.md §7. Edges are insert-only.
- **AR-10.6** [D] **Cross-workbench lineage** returns inaccessible nodes as **redacted references**: entity type and an opaque per-viewer key, with no name, path, content, checksum, ID or timestamp, and never expanded (ADR-020).

### AR-11 API — see [platform-api.openapi.yaml](../api/platform-api.openapi.yaml)
- **AR-11.1** [C] REST under `/api/v1`, with structured errors, request IDs, authentication and authorisation on every call. SSE for agent events.
- **AR-11.2** [C] The v0.2 endpoints are kept unchanged. The OpenAPI document adds the operations required by confirmed requirements.
- **AR-11.3** [P] Error envelope. Inaccessible resources return `not_found`. A readable resource with a denied action returns `forbidden`.
- **AR-11.4** [P] `Idempotency-Key` on creating operations.
- **AR-11.5** [D] **The OpenAPI documents are the contract sources of truth.** Platform TypeScript types and Phase 1 mocks are generated from `platform-api.openapi.yaml`. Simulator client types are generated from `simulator-service.openapi.yaml`.
- **AR-11.6** [C][P] Download links are single-use, user- and version-bound tokens, re-authorised when redeemed. They're never presigned S3 URLs.
- **AR-11.7** [D] **Safe byte serving** (ADR-017):
  - Every API-origin byte response is an attachment, with `nosniff` and `CSP: sandbox`.
  - Active types are served as `application/octet-stream`.
  - Previews are served only from the content origin through re-authorised preview tokens.

### AR-12 Simulator integration — see [simulator-service.openapi.yaml](../api/simulator-service.openapi.yaml) and ADR-024
- **AR-12.1** [C] The simulator is independent of Pi. The flow runs from tool, to job, to adapter, to Simulator Service, to storage, to lineage, to status.
- **AR-12.2** [D] The job-worker connects to the punderfill frontend through a production adapter (ADR-024). The frontend coordinates its GPU workers. The adapter translates the vendor's HTTP and S3 protocol into the platform's simulator interface.
- **AR-12.3** [D] The MVP uses a deterministic Mock Simulator implementing the same contract.
- **AR-12.4** [D] There's no shared code or data store with the simulator.
- **AR-12.5** [D] **OpenAPI is the source of truth for the platform Simulator Service contract** (ADR-018, ADR-024): request, status, cancel, results, artefacts, errors, capabilities, version. The platform interface declares whether a backend supports cancellation.
- **AR-12.6** [P] Inputs are pushed and outputs are pulled. The simulator holds no platform credentials.
- **AR-12.7** [C] The real adapter will later support GPU execution, structured outputs, timeouts and versions. GPU workloads are independently schedulable.
- **AR-12.8** [D] The Mock Simulator requires a bearer token for every operation except health and is reachable only from the job-worker over `sim`. The punderfill frontend uses a private ClusterIP and Kubernetes NetworkPolicy with the job-worker as its only platform caller (ADR-024).

### AR-13 Security — see [security-boundaries.md](../architecture/security-boundaries.md)
- **AR-13.1** [C] RBAC and resource authorisation, secrets protection, audit, sandbox restriction, file type and size validation, cross-workbench protection, prevention of unauthorised tool execution.
- **AR-13.2** [P][D] Dev identity provider for local and CI only. **The API refuses to start with dev auth outside `local` or `ci`** (R-18). Production uses SSO (protocol per F-29).
- **AR-13.3** [C][P] One central authorisation module, called by every path.
- **AR-13.4** [P] Audited actions: sign-in; member and role changes; grants; configuration snapshots; catalogue changes; delete and restore; `run_python` and `run_simulation`; download and preview token creation; authorisation denials.
- **AR-13.5** [C] Production uses separate service identities, a secret manager and network policies.
- **AR-13.6** [D] **Trust model and invariants I-1 to I-8** (security-boundaries §1–§2) are binding. LLM output, file content and Python code are untrusted. The tool surface is the agent's security boundary.
- **AR-13.7** [D] The **risk acceptance register** is reviewed at every phase exit. RA-01 is the only open acceptance.

### AR-14 Observability and operations
- **AR-14.1** [C] Structured logs and request IDs from Phase 2. OpenTelemetry and centralised logs in production.
- **AR-14.2** [P] The request ID is propagated through queues, workers, tools, the Sandbox Manager and the simulator.
- **AR-14.3** [C] Performance metrics are measured; targets come after baselines. [P] Python queue wait and execution duration are added.
- **AR-14.4** [C] Production health checks, limits, versioned images, rollback, CI/CD.

---

## Acceptance Criteria

AC-01 to AC-12 are confirmed from v0.2 [C]. Their verification steps make them testable without changing their meaning. AC-13 and AC-14 are from v0.3 [D]. **AC-15 to AC-18 are new in v0.4** [D]. **AC-19 and AC-20 were added by ADR-023** [D]. Every AC is automated at the seam shown. "Scenario n" refers to the owner's ten v0.4 acceptance scenarios; the mapping is at the end of this section.

| ID | Criterion | Verification | Seam |
|---|---|---|---|
| **AC-01 Workbench Management** [C] | Users can create, rename and switch workbenches. Unauthorised users can't access private workbench resources. | Create, rename and list workbenches; the ID is stable. A non-member gets `not_found` on the workbench, files, content, preview and download tokens, sessions, transcripts, jobs, Python executions, simulations, lineage and search, through both the API and agent tools. **Role matrix:** every API operation and tool is checked against PR-1.4. | API, E2E |
| **AC-02 Agent Configuration** [C] | Different workbenches can use different approved model, tool and skill configurations. | Two workbenches save different snapshots. Each run references its exact `agent_config_version_id`. Snapshots are immutable (an update creates a new version, and a stale `If-Match` gets `version_conflict`). A disabled tool is blocked by `beforeToolCall`. Unapproved models, unmet skill tool requirements and oversized skills get `config_invalid`. | API |
| **AC-03 Chat** [C] | Users can send messages, receive streamed responses, view tool activity, and resume sessions. | Using the scripted LLM:<br>• tokens stream over SSE, and tool events show status and results;<br>• a disconnect doesn't cancel the run;<br>• replay inside the window has no gaps, and duplicates are dropped by ID;<br>• an expired cursor gets `cursor_expired` plus the persisted state;<br>• no per-token rows exist.<br>**Transcript:** a reopened session's transcript contains every user, assistant (including `toolCall` blocks) and tool-result message, and continuing it sends a provider-valid history. | API, E2E |
| **AC-04 File Management** [C] | Users can upload, edit, move, rename, download and version supported files. | As in v0.3. **Concurrency:** two concurrent `write_file` calls to one path produce versions N+1 and N+2. | API, E2E |
| **AC-05 Result Viewer** [C] | The viewer correctly opens PDF, CSV, MD, HTML and TXT. HTML content stays sandboxed. *(Scenario 9)* | Each format opens, plus PNG, JPEG and SVG [D]. Hostile fixtures:<br>• HTML with inline, external and event-handler scripts;<br>• SVG with `<script>` and `onload`;<br>• HTML disguised as `.png`;<br>• Markdown with raw `<script>` and `<img onerror>`;<br>• a PDF with JavaScript actions.<br>For each, **no script executes** (a DOM marker never appears), no app cookie or storage is readable, no API call or external load happens, and no top-level navigation, form submission or popup occurs. **Direct navigation** to `GET /files/{id}/content`, version content and a download link for the HTML and SVG fixtures returns `Content-Disposition: attachment`, `nosniff`, `CSP: sandbox` and `application/octet-stream`, and doesn't render. Preview iframes have no sandbox allowances, and preview URLs are on the content origin. | E2E, API |
| **AC-06 Small File Storage** [C] | A 10 KB CSV can be written, immediately retrieved, and eventually packed into an S3 object that meets the minimum-size policy. | As in v0.3 (same-workbench filler files, per-workbench pack isolation enforced by the database). [P] Packing is triggered by the test hook `runPackJobNow(workbenchId)`. | Storage, API |
| **AC-07 Storage Recovery** [C] | A service interruption during packing doesn't lose committed file versions. | Fault injection at each pack step (as in v0.3), **plus one Compose-level test** that SIGKILLs the job-worker mid-pack and checks every committed version after restart (R-24). | Storage, Compose |
| **AC-08 Agent File Access** [C] | The agent can read an authorised file through a tool without knowing its physical storage format. | As in v0.3. | API |
| **AC-09 Simulator Integration** [C] | The agent can submit a mock simulation, monitor its status and retrieve its results. | As in v0.3, asynchronous tools. | API |
| **AC-10 Traceability** [C] | A simulation result can be traced to exact input file versions, simulator version, tool execution and agent run. | As in v0.3, plus `configured_by` → snapshot. | API |
| **AC-11 Sharing** [C] | Authorised users can access shared resources. Revoked users lose access. | As in v0.3. Additionally:<br>• the grantee's `run_python` can use a shared input version;<br>• after revocation, a queued `python_execution` using it fails with `access_revoked`;<br>• lineage nodes on the revoked side become redacted references. | API |
| **AC-12 Deployment** [C] | The complete MVP starts with Docker Compose and passes automated integration tests. | As in v0.3, plus a **topology check**:<br>• sandbox-manager is its own container, on `sandbox-control` only;<br>• only it mounts the runtime socket;<br>• the networks match security-boundaries §3;<br>• the API refuses to start with `AUTH_MODE=dev` in a non-local environment;<br>• the agent-worker refuses to start without `AGENT_PROVIDER_ATTRIBUTION`. | Compose |
| **AC-13 Sandbox Security (configured Compose runtime)** [D] | Python executes in an isolated CPU sandbox with no network, no credentials and enforced limits. *(Scenario 3; RA-01 control C7)* | Adversarial fixtures in sandbox code:<br>• DNS lookup, TCP or UDP egress to the internet and to postgres, redis, S3, api, sandbox-manager and the simulator all fail (no interfaces besides loopback);<br>• there's no runtime socket or host path;<br>• the environment has no secrets;<br>• the process runs as non-root with no capabilities;<br>• writing to the root filesystem fails;<br>• symlink, hard-link and device outputs are rejected;<br>• fork bomb, memory hog, CPU spin, output-fill and sleep-past-timeout end as `failed` with `oom`, `timeout` or `output_quota_exceeded` without affecting the host or other executions;<br>• no labelled container or staging directory remains after success, failure, timeout or cancellation;<br>• the Sandbox Manager's environment has no DB, S3, Redis, LLM or application credentials.<br>**Phase 6 gate:** re-run on the production runtime (RA-01 C8). | API, Compose |
| **AC-14 Simulator Contract** [D] | The mock fulfils the platform contract and the production adapter translates the vendor protocol. *(Scenario 10, ADR-024)* | In CI, validate every Mock Simulator response against `simulator-service.openapi.yaml`, covering submit (including idempotent replay and key reuse), status, cancel (`202`, `not_cancellable`, `run_terminal`), results, artefact checksums, error categories, the version header, and rejection of missing or invalid service tokens. The Phase 6 gate verifies the punderfill adapter against recorded punderfill responses in the company environment. | Contract, adapter |
| **AC-15 Python Analysis Workflow** [D] | An agent can analyse an authorised CSV with generated Python, and the outputs are versioned, previewable and fully traceable. *(Scenarios 1–6)* | With the scripted LLM:<br>• **Read:** the agent calls `read_file` on an authorised CSV (scenario 1).<br>• **Generate:** it calls `run_python` with generated code reading `/input/data.csv` and writing `summary.csv`, `plot.png` and `report.md` (scenario 2).<br>• **Execute:** it runs in the CPU sandbox without a network (scenario 3; AC-13).<br>• **Store:** the three outputs plus the log are committed as new file versions in `output_folder`, appear on the workbench event stream, and the tool result lists their version IDs (scenario 4).<br>• **Preview:** in the Result Viewer, the CSV renders as a grid, the PNG through the content origin and the Markdown sanitised (scenario 5; E2E).<br>• **Lineage:** from `plot.png`'s version, the lineage API returns the Python execution (`code_sha256` equal to SHA-256 of the code in the transcript's `toolCall`; `image_digest`, `python_version`, `package_manifest_sha256`, `job_id`, limits), the input CSV version and its SHA-256, the tool execution and version, the agent run, and the configuration snapshot. `GET /python-executions/{id}` returns `code_text` to an authorised user (scenario 6). | API, E2E |
| **AC-16 Interruption and Cancellation** [D] | Worker interruption and cancellation leave consistent, recoverable state. *(Scenario 7)* | (a) **Cancel during `run_python`:** the job goes to `cancelled`, the container is removed, no outputs are committed, the run is `cancelled`, the turn is repaired, and the next message succeeds.<br>(b) **Kill the agent-worker mid-turn:** the run fails with `worker_lost`, its Python job is cancelled, the transcript keeps the provisional assistant `toolCall` plus a synthetic tool result and a `platform_interruption` entry, and the session continues.<br>(c) **Kill the job-worker during execution:** the job fails with `worker_lost`, the tool returns that code, and the sandbox is cleaned up.<br>(d) **Restart the sandbox-manager:** the result is `sandbox_lost`, with cleanup.<br>(e) **Timeout:** the result is `timeout`, and the log is committed.<br>(f) **Second message while a run is active:** `run_active`.<br>(g) **Cancel with Redis pub/sub disabled** still completes through polling within the poll interval plus the grace period. | API, Compose |
| **AC-17 Cross-Workbench Isolation** [D] | Unauthorised cross-workbench access is blocked on every path. *(Scenario 8)* | User and agent in workbench B, with **no** grant to A:<br>• `read_file`, `list_files`, `search_files`, `run_python` inputs, `run_simulation` inputs, preview and download tokens, content-origin fetches and every API read of A's resources return `not_found`;<br>• `write_file` and copy into A are rejected.<br>With a read grant: reads succeed, and every write path is rejected with `forbidden`.<br>Lineage across the boundary returns redacted references with **no** ID, name, path, content, checksum or timestamp. Redacted keys differ between viewer workbenches and aren't expanded. | API |
| **AC-18 Context Window** [D] | Context exhaustion fails fast with a structured error. | The admission check rejects an oversized message with `409 context_exceeded` and creates no run. A scripted provider overflow error during a run makes the run fail with `context_exceeded`, repairs the transcript, and sends `run_failed{code: context_exceeded}` over SSE. | API |
| **AC-19 Library and Domain Bundles** [D] *(ADR-023)* | A workbench can apply and customise a Domain Bundle and use its own skills and prompts. | • Applying the seeded `underfill` bundle and saving produces a snapshot that records the bundle and version with `customised: false`; removing one item makes it `customised: true`.<br>• Publishing a newer bundle version changes no existing snapshot or run.<br>• A workbench-scope skill and a `system` prompt authored by an editor appear in the system prompt, in the AR-5.4 order, only after an owner saves a snapshot.<br>• A fork records `forked_from`, and editing it never changes the original.<br>• Workbench B gets `not_found` on workbench A's items, and a snapshot in B referencing one is rejected with `config_invalid`.<br>• A `message` prompt is inserted into the chat input with its variables filled (E2E). | API, E2E |
| **AC-20 Custom Tools** [D] *(ADR-023)* | Users can define `preset` and `script` tools without widening the tool security boundary. | • A `preset` over `run_simulation` calls the simulator with the fixed parameters; the model can't override a fixed argument.<br>• A preset based on a preset or a script is rejected.<br>• A `script` tool call produces a Python execution with the same limits, output validation and lineage as `run_python`, and its lineage names the script tool version.<br>• With `run_python` disabled in the snapshot, an enabled `script` tool still works and `run_python` is blocked.<br>• The handler allowlist test passes: 8 builtin handlers plus the two dispatchers, and no other handler can be registered.<br>• A tool name that duplicates another or shadows a builtin is rejected with `config_invalid`. | API |

**Scenario mapping:**

| Scenario | Covered by |
|---|---|
| 1–6 | AC-15 (with AC-13 for 3, AC-05 for 5) |
| 7 | AC-16 |
| 8 | AC-17 (with AC-01 and AC-11) |
| 9 | AC-05 |
| 10 | AC-14 |

**MVP definition** [D] (ADR-011, ADR-015): the MVP covers **Phases 0–5**. It's complete when **AC-01 to AC-20** (AC-19 and AC-20 added by ADR-023) pass on Docker Compose, with AC-14 counting the mock run only. Phase 6 Kubernetes deployment is post-MVP. **Phase 6 gates:**
- punderfill adapter verification against recorded vendor responses in the company environment (AC-14, ADR-024);
- IT approval of the production sandbox runtime;
- re-running AC-13, plus the sandbox parts of AC-15 and AC-16, on that runtime (closes RA-01).

---

## Implementation Decisions

### Phasing

Each phase's exit criterion must pass before the next phase starts [C]. The work breakdown is in the [implementation plan](../implementation-plan.md).

| Phase | Deliverables | Exit criterion |
|---|---|---|
| **0 Architecture Validation** [C] | Pi verification and pin (ADR-012). Component architecture, data model, security boundaries, platform and simulator OpenAPI, tool contracts, ADR-001 to ADR-022, implementation plan, review resolution. **Owner sign-off of v0.4.** CI container-runtime check (R-22). | Architecture reviewed and integration risks identified. **[D]** In addition: owner sign-off of v0.4, and decisions D-01 to D-08 either recorded or explicitly deferred with an owner. |
| **1 Frontend Foundation** [C] | Three-column UI, switcher, explorer, Result Viewer (including PNG, JPEG and SVG preview through a **mock content origin**, using the iframe and img rules), Mock Chat (transcript-shaped), and mocks **generated from `platform-api.openapi.yaml`**. | All primary UI workflows can be demonstrated against mock services. |
| **2 Backend & Pi Agent** [C][D] | API, PostgreSQL, workbenches with membership authorisation, Redis/BullMQ, agent-worker, **`agent-runtime` on pi-agent-core 1.5.2** behind the lint boundary, configuration snapshots, **transcript persistence and repair**, Redis Streams to SSE, **cancellation and one active run**, **context fail-fast**, scripted `streamFn`, a mock tool only (R-21), dev-auth kill switch, required attribution configuration, request IDs. **Spikes S-1a to S-1d pass.** | Users can chat with an agent and run a mock tool. AC-02, AC-03 and AC-18 pass. Cancellation and interruption parts of AC-16 pass for a mock tool. |
| **3 Storage & Traceability** [C][D] | Unified File API, PostgreSQL staging, packing as jobs (two-step, uncompressed), standalone objects, version allocation, `storage_objects.workbench_id`, the **file tools** and attachments, lineage, **content-origin listener**, safe byte serving, preview and download tokens, test hooks and the SIGKILL test. | Files stay accessible and traceable whatever their physical storage state. AC-04 to AC-08 and AC-10 (file parts) pass. |
| **4 Simulator & Job Execution** [C][D] | Simulation jobs, a Mock Simulator implementing the **OpenAPI contract with service authentication** on the `sim` network, generated client types, the contract suite, simulation tools, job status streaming, result persistence, end-to-end lineage. | The agent can run a complete simulation workflow. AC-09, AC-10 and AC-14 (mock) pass. |
| **5 Security, Sandbox & Python Analysis** [C][D] | Full RBAC, read-only grants, **lineage redaction**, audit logging, the **sandbox-manager** container and **`run_python`** under RA-01 controls C1–C7, spike S-3 (mount and quota mechanism), security tests, failure recovery. | Cross-workbench isolation and sandbox restrictions pass automated tests. **AC-01 to AC-20 all pass (MVP complete; AC-19 and AC-20 added by ADR-023).** |
| **6 Enterprise Deployment** [C] — *post-MVP* [D] | Kubernetes manifests or Helm, CI/CD, secrets, observability, production configuration, documentation. **Production sandbox runtime ADR, IT approval, and Kubernetes no-network staging mechanism.** Real simulator integration, contract run, numerical validation. Content-origin production domain. Attribution policy. | Passes company infrastructure and security acceptance. **RA-01 closed.** |

**Amendment (ADR-023) [D].** Phase 2 also delivers the Library (scopes, skills, prompts, Domain Bundles, apply and customise, the Library UI). Phase 4 also delivers `preset` tools and the seeded `underfill` bundle. Phase 5 also delivers `script` tools. The MVP exit is **AC-01 to AC-20**.

**Note [D].** Python analysis is a core MVP capability but is delivered in Phase 5, because it depends on Unified File Storage (Phase 3), the job infrastructure (Phases 2–4) and the sandbox security controls (Phase 5). It's inside the MVP (ADR-011).

### Modules

| Module | Responsibility | Interface |
|---|---|---|
| **web** | UI. Content-origin rendering rules. | Public REST and SSE only |
| **api** | HTTP surface, authentication, request IDs, SSE fan-out, **content-origin listener** | `platform-api.openapi.yaml` |
| **shared-types** | **Generated** from the platform and simulator OpenAPI documents. Event and error types. | Types and schemas |
| **workbench** | Workbenches, membership, roles, grants, **central authorisation**, lineage redaction keys | `can(actor, action, resource)` |
| **storage** | Unified File Storage (only module touching S3 or `staged_blobs`) | `write`, `read`, `list`, `move`, `copy`, `delete`, `restore`, `pack`, `recover`, plus test hooks |
| **traceability** | Lineage edges, queries, redaction | `record(edge)`, graph queries |
| **library** | Library Items, scopes, versions, forks, Domain Bundles, snapshot reference validation (ADR-023) | `resolve(ref, workbench)`, `validateRefs(snapshot)` |
| **tool-registry** | The 8 builtin tool definitions and handlers, plus the `preset` and `script` dispatchers (ADR-023). `run_python` handler (job client and await). | `invoke(tool, input, ctx)` as an `AgentTool` factory |
| **skill-registry** | Skill versions, validation, rendering | `render(snapshot)` |
| **agent-runtime** | **The only Pi importer.** Agent construction, transcript store and repair, context policy, scripted `streamFn`. | `runAgentTurn`, `projectTranscript`, `validateConfigSnapshot` |
| **simulator-adapter** | Generated Simulator client, input push, output pull, commit | Submit, status, cancel, collect |
| **sandbox client** (in job-worker) | Sandbox Manager control-API client, content validation, commit | Execute, cancel, collect |
| **agent-worker**, **job-worker** | Workers | — |
| **sandbox-manager** (deployable) | Container lifecycle, staging, structural validation, janitor | Internal control API (security-boundaries §4.4) |
| **mock-simulator** (Python) | Deterministic Simulator Service | Simulator OpenAPI |

### API

The full contract is [platform-api.openapi.yaml](../api/platform-api.openapi.yaml). All v0.2 confirmed routes [C] are present unchanged:
- workbenches;
- members;
- `POST /resource-grants`;
- workbench files;
- `GET /files/{id}`, `GET/PUT /files/{id}/content`, `GET /files/{id}/versions`;
- `POST /folders`;
- sessions and messages;
- agent-run events and cancel;
- simulations;
- the three lineage routes.

The v0.4 additions cover:
- member update and removal; grant list and revoke;
- the catalogue; agent configuration snapshots;
- rename, move, copy, delete and restore; version content;
- **preview tokens and content origin**; download links and redemption;
- search and shared listing;
- session list and transcript; agent-run state;
- jobs and job cancel;
- **Python executions**, Python lineage;
- workbench events.

### Storage behaviour
- **Commit rule.** Small writes commit the version row and staged bytes in one transaction. Large writes verify the S3 upload, then commit.
- **Pack lifecycle** [D][P]: one workbench per pack job, no compression in the MVP.
  1. Select staged versions up to the target size.
  2. Build the pack and check its size.
  3. Upload, read back and verify.
  4. In **one transaction**, flip the versions to `packed` and insert the pack entries.
  5. Run a separate idempotent cleanup that deletes the staged bytes (R-11).

  A crash before step 4 leaves staged bytes authoritative and an orphaned pack for GC. A crash after it leaves packed metadata authoritative and leftover staged bytes for cleanup.
- **Read path.** Staged row, ranged GET or standalone GET, then SHA-256 verification. A mismatch is a hard error.
- **Idempotency.** Deduplicate by idempotency key, never by content.

### Simulator Service contract [D]
The platform HTTP contract implemented by the mock is defined in [simulator-service.openapi.yaml](../api/simulator-service.openapi.yaml): capabilities (with a parameter JSON Schema), multipart submit with idempotency, status, cancel, results manifest, artefacts with SHA-256, a structured error taxonomy, the `X-Simulator-Version` header, and bearer service authentication. Production integration follows ADR-024.

[P] The Mock Simulator is deterministic (outputs are a pure function of input hashes and parameters) and supports test-only parameters for duration, failure, timeout and ignoring cancel.

---

## Testing Decisions

- **What makes a good test** [C][D]. Tests check observable behaviour through a public seam. **Permitted exceptions (R-23):**
  - fault injection at the storage seam;
  - **read-only invariant assertions** through a test-only inspector, for example "no per-token rows" and "no leftover sandbox containers";
  - the single database-constraint probe in AC-06.

  Tests never assert *how* results are produced. Synthetic data only.
- **Three primary seams** [D] (ADR-006):
  1. **HTTP API integration** against Compose, with the scripted `streamFn` and the Mock Simulator. Covers AC-01 to AC-04, AC-08 to AC-13 and AC-15 to AC-18.
  2. **Storage service interface** with fault injection. Covers AC-06 and AC-07.
  3. **Playwright E2E.** Covers AC-01, AC-03, AC-04, AC-05 and the AC-15 preview step.
- **Simulator contract tests** [D]: response validation against OpenAPI for the mock in CI. The Phase 6 adapter tests use recorded punderfill responses in the company environment (ADR-024).
- **Named test hooks** [P] (R-24):
  - `runPackJobNow(workbenchId)`;
  - storage fault points;
  - queue pause and resume;
  - Redis pub/sub disable (AC-16g).

  They're compiled only into test builds and never exposed by the production API.
- **Compose-level process tests** [D]: SIGKILL of the job-worker, agent-worker and sandbox-manager (AC-07, AC-16).
- **Spikes** are tests too. S-1a to S-1d (Phase 2) and S-3 (Phase 5) are kept as regression tests.
- **No unnecessary test infrastructure** [D].
- **Prior art.** None yet. The Phase 2 harness is the template.

---

## Out of Scope (MVP)

- Real Underfill Simulator integration, GPU execution, numerical validation (Phase 6 or a separate track).
- Kubernetes deployment, and the production sandbox runtime and staging mechanism (Phase 6).
- PDF editing. Image editing.
- Hard deletion on demand, and retention rules other than the Trash. *(The Product Owner's 2026-12-12 decision (HC-06) brought the Trash into the MVP: a 30-day retention, then an automatic permanent purge with pack compaction. F-07 stays open for everything else.)*
- Deleting or archiving workbenches.
- Cross-workbench write. Grants on sessions, jobs or configuration.
- Full-text search.
- A direct-simulation UI form. External connector tools (HTTP or MCP). Sharing workbench-scope Library Items between workbenches. Personal (per-user) Library scope. *(ADR-023 moved skill authoring and `preset` / `script` tool creation into the MVP.)*
- **Asynchronous Python tools.** Python runtimes other than the approved image. Package installation at runtime. **Any sandbox network access.** GPU execution for Python.
- Persisting the generated Python code as a workbench file (it's recorded on the execution record instead).
- Context truncation, summarisation or compaction.
- Binary skill resources and on-demand skill loading.
- LLM quotas and billing (usage is recorded only).
- Shared sessions and co-editing.
- Numerical performance targets.
- Multi-region and high availability.
- JavaScript in HTML or SVG previews.
- Packs spanning workbenches, and physical repacking for sharing.
- Token-level events in PostgreSQL.

---

## Open decisions (product owner)

| ID | Decision | Default in this spec | Blocks |
|---|---|---|---|
| **D-01** | Provider attribution header policy (`AGENT_PROVIDER_ATTRIBUTION`: `none` or `pi-default`) | No default. `none` in Compose and CI. | Production LLM use (Phase 6). Not the MVP. |
| **D-02** | RA-01: named individual risk owner, and confirmation of the 2027-05-13 expiry date | **Decided 2026-11-13:** the Product Owner who signed off v0.4 is the named risk owner. Expiry 2027-05-13 confirmed. | — (closed) |
| **D-03** | Python limits and timeouts (120 s default / 600 s max job timeout, 2 vCPU, 4 GiB, 512 MiB output, 50 files, 2 concurrent per workbench) | **Decided 2026-12-02:** the listed defaults. They are deployment configuration, so they may be retuned for the company cluster without a code change. | — (closed) |
| **D-04** | Python sandbox image package set (for example numpy, pandas, scipy, matplotlib, …) and the Python version | **Decided 2026-12-02:** Python 3.13 with numpy, pandas, scipy, matplotlib, openpyxl and scikit-learn (versions pinned in the image manifest, PR-8.5). | — (closed) |
| **D-05** | Python output allowlist (`csv tsv txt md json png jpg jpeg svg html pdf`) and committing valid outputs on a non-zero exit | **Decided 2026-12-02:** the listed allowlist; on a non-zero exit the run is `failed` and valid outputs are still committed ([agent-tools.md](../api/agent-tools.md#run_python)). | — (closed) |
| **D-06** | Whether cancelling an agent run cancels the simulations it submitted | **Decided 2026-11-18:** the user chooses. When the run has submitted simulations that are still active, cancelling asks whether to stop them too; the default is to keep them running. Simulations can still be cancelled on their own later. | — (closed) |
| **D-07** | Skill caps (32 KiB per skill, 96 KiB total) and text-only resources | **Decided 2026-11-14:** the Product Owner confirmed the proposed caps and the text-only rule unchanged. | — (closed) |
| **D-08** | Content origin in production as a separate registrable domain (IT and Security) | Required [P] | Phase 6 |
| **D-09** | Library caps and model-context headroom (ADR-023) | **Decided 2026-11-14:** 8 KiB per prompt; 96 KiB for the complete rendered system prompt; 32 enabled tools per snapshot; 100 workbench-scope item identities. Admin-adjustable platform defaults; fixed input plus reserved output must fit within 50% of the model context. Counting and enforcement: [D-09 decision](../decisions/d-09-library-caps-proposal.md). | — (closed) |

Still pending from the v0.2 review (not resolved by v0.4; see the [review resolution](../architecture/review-resolution.md#pending-findings-from-the-v02-review)): F-05, F-07, F-08 (now production runtime, RA-01 closure), F-11, F-15, F-29, F-34, F-47, F-48, F-49, F-50, F-51, F-55, F-56, F-57, F-59.

---

## Further Notes

- **Source format.** The v0.2 source is the verified Markdown conversion (`docs/specs/archive/Architecture & Technical Specification v0.2.md`). The original RTF was removed on 2026-11-14 by the Product Owner's decision; the Markdown is now the source of record. F-41 is resolved.
- **Development rules** [C]: v0.2 §14 applies unchanged. In particular: never bypass authorisation, never make Redis or temporary files the only durable copy, never assume a file is a standalone S3 object, and get approval before architecture changes.
- **Tracker.** No issue tracker is configured. The specs live in `docs/`.
