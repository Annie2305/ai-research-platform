# AI Research Platform

## Architecture & Technical Specification v0.2

**Date:** 2026-11-13
**Status:** Proposed for implementation
**Primary Framework:** Pi Agent SDK
**Development Model:** AI-assisted development using Opus 5.5
**Initial Deployment:** Local Docker Compose
**Target Deployment:** Enterprise Kubernetes

---

# 1. Product Requirements

## 1.1 Objective

Build a modular, multi-workbench Agentic AI Platform for engineering and scientific research.

The platform shall allow users to:

- Collaborate with LLM agents through natural language.
- Manage files and folders in a persistent workspace.
- Preview and edit scientific data and documents.
- Execute scientific simulators and external tools.
- Configure workbench-specific LLMs, tools, and skills.
- Trace relationships among source files, agent executions, simulation runs, and generated outputs.
- Share authorized resources across workbenches.
- Operate within enterprise security and storage policies.

The first domain integration shall be an Underfill Simulator. The platform must remain domain-independent.

# 2. Architecture Principles

**AP-01 — Modular Architecture**
Use a modular monolith for the initial backend, with separately deployable workers and simulator services.

**AP-02 — Pi Agent as Core Runtime**
Use Pi Agent SDK for agent execution, tool calling, context handling, and model interaction.
Avoid modifying Pi core source code. Prefer supported SDK interfaces and extensions.

**AP-03 — Workbench Isolation**
Each workbench owns its configuration, files, sessions, jobs, and domain knowledge.
Access across workbenches requires explicit authorization.

**AP-04 — Unified File Access**
All platform components shall access persistent files through a common File API or trusted internal storage adapter.

**AP-05 — Immutable Traceability**
Every committed file version and simulation execution shall have stable identifiers and immutable provenance records.

**AP-06 — Deployment Portability**
Use environment-based configuration and containerized services. Avoid dependencies on local host paths or a specific Kubernetes cluster.

**AP-07 — Security by Default**
Enforce authentication, authorization, execution isolation, audit logging, and least-privilege service access.

# 3. Technology Stack

| Layer | Proposed Technology |
|---|---|
| Frontend | Next.js, React, TypeScript |
| UI | Tailwind CSS, shadcn/ui |
| Backend API | Node.js, TypeScript |
| Agent Runtime | Pi Agent SDK |
| Agent Execution | Dedicated TypeScript workers |
| Job Queue | BullMQ, Redis |
| Sandbox | Isolated containers |
| Simulator Integration | REST API, Python |
| Database | PostgreSQL |
| Object Storage | S3-compatible storage |
| File Storage Adapter | TypeScript |
| Local Deployment | Docker Compose |
| Production Deployment | Kubernetes |
| Observability | Structured logs, OpenTelemetry |
| Authentication | Local development auth; enterprise SSO in production |

Technology choices must be validated against actual Pi SDK compatibility and company infrastructure before implementation.

# 4. Frontend Specification

## 4.1 Main Layout

Use a resizable three-column layout:

| Position | Component | Default Width |
|---|---|---|
| Left | File Explorer | 20% |
| Center | Result Viewer | 45% |
| Right | AI Chat | 35% |

A Workbench Switcher shall appear in the top navigation.
All panels shall support resizing and collapsing. The Result Viewer shall support fullscreen mode.

## 4.2 AI Chat

Functional requirements:

- Streaming LLM responses.
- Persistent chat sessions.
- Tool execution status and results.
- Cancel or stop active agent execution.
- File references and attachments.
- Workbench-specific agent configuration.
- Error handling and execution history.
- Links to generated files and simulation runs.

## 4.3 Result Viewer

Supported formats:

| Format | Preview | Edit |
|---|---|---|
| PDF | Yes | No, initially |
| CSV | Yes | Yes |
| Markdown | Yes | Yes |
| HTML | Sandboxed | Source editing |
| TXT | Yes | Yes |

Additional requirements:

- Multiple document tabs.
- Save as a new file version.
- Open files directly from File Explorer or Agent output.
- Display file version and provenance information.
- Never execute uploaded HTML with application privileges.
- Use size limits and streaming or pagination for large files.

## 4.4 File Explorer

Required operations:

- Upload and download.
- Create files and folders.
- Rename, move, copy, and delete.
- Edit supported files.
- View file history.
- Restore a previous version as a new version.
- Display AI-generated files automatically.
- Display simulator outputs automatically.
- Share resources with authorized users or workbenches.

Use logical folders stored in PostgreSQL. Do not treat S3 prefixes as the authoritative folder structure.

## 4.5 Workbench Switcher

Users can:

- Create a workbench.
- Rename a workbench.
- Switch between authorized workbenches.
- Configure workbench settings.
- Manage members and permissions.
- Configure LLM providers, tools, and skills.

Example workbenches:

- CoWoS-AP6
- CoWoS-AP3
- Custom Research Workbench

Use immutable workbench IDs independent of display names.

# 5. Backend Components

## 5.1 API Server

Responsibilities:

- Authentication and authorization.
- Workbench management.
- File operations.
- Chat session management.
- Agent execution requests.
- Job management.
- Traceability queries.
- Streaming responses.

All APIs shall use versioned routes, structured errors, and request identifiers.

## 5.2 Pi Agent Runtime

Responsibilities:

- LLM interaction.
- Agent execution loop.
- Context assembly.
- Tool selection and invocation.
- Streaming events.
- Session state integration.

The application shall provide adapters for persistent sessions and workbench context.
Agent execution must enforce workbench-specific permissions before accessing tools or data.

## 5.3 Tool Registry

Tool definitions shall include:

- Tool ID and version.
- Name and description.
- Input and output schemas.
- Execution endpoint or handler.
- Required permissions.
- Timeout and resource limits.
- Workbench availability.
- Audit and traceability metadata.

Initial tools:

- `list_files`
- `read_file`
- `write_file`
- `search_files`
- `run_simulation`
- `get_simulation_status`
- `get_simulation_results`

Tool implementations shall validate input schemas and permissions independently of the LLM.

## 5.4 Skill Registry

Support reusable, versioned domain skills.
Each skill includes:

- Skill ID and version.
- SKILL.md instructions.
- Optional supporting resources.
- Required tools.
- Access permissions.

Workbenches may enable approved skills independently.

## 5.5 Job Manager

Support long-running tasks using durable job records and asynchronous workers.
Job states:

`queued → running → succeeded / failed / cancelled`

Requirements:

- Job ID and workbench ID.
- Progress and status updates.
- Retry policy.
- Timeout handling.
- Cancellation where supported.
- Idempotent job submission.
- Worker crash recovery.
- Persistent output references.

Redis is used for queue coordination, not as the authoritative system of record.

## 5.6 Sandbox Manager

Execute untrusted code in isolated environments.
Requirements:

- Per-execution isolation.
- CPU, memory, disk, and execution time limits.
- Restricted network access.
- No privileged host access.
- No default access to enterprise secrets.
- Scoped file access.
- Execution logs and cleanup.

The sandbox must not have unrestricted access to the application database or S3 credentials.

# 6. Unified File Storage Service

## 6.1 Objectives

Storage implementation must be transparent to users, agents, tools, and simulators.
It must satisfy:

1. Seamless operation.
2. Full traceability.
3. Company storage policy compliance.

## 6.2 Storage Policy

Assume company S3 requires each uploaded object to be at least 256 KB.
The service shall support:

- Durable staging of small files.
- Packing multiple small files into larger objects.
- Optional compression.
- Final object size validation.
- Content checksums.
- Transparent unpacking.
- Background compaction.
- Failure recovery.

The packing threshold must be configurable and should include a safety margin above 256 KB.
Compression alone does not guarantee compliance with the minimum object size.

## 6.3 File Read

`read_file(file_id, version_id)`

The service shall:

- Authorize access.
- Resolve the logical file version.
- Locate the content in staging or packed storage.
- Decode and verify content.
- Return the original bytes.

Users and tools must not need to know whether a file is packed.

## 6.4 File Write

`write_file(workbench_id, path, content)`

The service shall:

- Authorize the operation.
- Persist content durably.
- Create a new immutable file version.
- Record its checksum.
- Update metadata atomically where possible.
- Queue packing when required.
- Return the committed file version.

A successful response must not be issued before the file is durably recoverable.

## 6.5 Packing Strategy

Small files shall be grouped into immutable pack objects.
Maintain a pack index containing:

- Pack ID.
- S3 object key.
- File version IDs.
- Entry offsets or archive entry names.
- Compression metadata.
- Checksums.
- Packing status.

A pack shall be uploaded only after its final object size satisfies company policy.
If a pack cannot reach the required size, retain files in durable staging until packing is possible, or use a policy-approved padding strategy.
Do not delete staged content until pack upload, verification, and metadata transition are complete.

## 6.6 Storage Failure Handling

Required behavior:

- Retry failed pack uploads.
- Detect orphaned objects.
- Recover interrupted metadata transitions.
- Verify checksums after retrieval.
- Preserve existing committed versions.
- Prevent duplicate logical versions on retries.
- Support safe garbage collection.

The staging storage technology and its durability requirements must be approved before production deployment.

# 7. Data Model

Use PostgreSQL as the authoritative metadata and lineage database.

## 7.1 Core Tables

| Table | Primary Fields |
|---|---|
| users | id, identity_provider_id, status |
| workbenches | id, name, owner_id, settings |
| workbench_members | workbench_id, user_id, role |
| resource_grants | resource_id, grantee, permission |
| agent_configs | id, workbench_id, model_config, version |
| tool_configs | id, workbench_id, tool_id, enabled |
| skill_configs | id, workbench_id, skill_id, version |
| chat_sessions | id, workbench_id, user_id |
| messages | id, session_id, role, content |
| agent_runs | id, session_id, config_version, status |
| tool_executions | id, agent_run_id, tool_version, status |
| folders | id, workbench_id, parent_id, name |
| files | id, workbench_id, folder_id, name |
| file_versions | id, file_id, version, hash, storage_ref |
| storage_objects | id, object_key, status, checksum |
| pack_entries | pack_id, file_version_id, entry_ref |
| jobs | id, workbench_id, type, status |
| simulation_runs | id, job_id, simulator_version, status |
| lineage_edges | source_type, source_id, target_type, target_id, relation |
| audit_events | id, actor_id, action, resource_id, timestamp |

Use UUIDs or equivalent stable identifiers.
Enforce foreign keys, uniqueness constraints, and workbench-scoped authorization.

## 7.2 Traceability

Required relationships:

- Agent Run → Tool Executions.
- Agent Run → Input File Versions.
- Tool Execution → Simulation Run.
- Simulation Run → Input File Versions.
- Simulation Run → Output File Versions.
- Generated Recipe → Source Data and Agent Run.

Each simulation shall record:

- Simulator version.
- Input file versions and hashes.
- Execution parameters.
- Job ID.
- Status and timestamps.
- Output file versions.
- Relevant agent and user identifiers.

Lineage must not depend on physical S3 object keys.

## 7.3 Workbench Sharing

Default policy: private.
Authorized sharing shall use explicit resource grants.
A shared file shall retain its original ownership and provenance.
Revoking a grant shall prevent future access without deleting the original resource.
Backend authorization must be enforced on every resource access, including access through agent tools, search, previews, and generated download links.

# 8. API Contracts

Initial REST API design:

## Workbench API

- `POST /api/v1/workbenches`
- `GET /api/v1/workbenches`
- `GET /api/v1/workbenches/{id}`
- `PATCH /api/v1/workbenches/{id}`
- `POST /api/v1/workbenches/{id}/members`
- `POST /api/v1/resource-grants`

## File API

- `GET /api/v1/workbenches/{id}/files`
- `POST /api/v1/workbenches/{id}/files`
- `GET /api/v1/files/{id}`
- `GET /api/v1/files/{id}/content`
- `PUT /api/v1/files/{id}/content`
- `GET /api/v1/files/{id}/versions`
- `POST /api/v1/folders`

## Agent API

- `POST /api/v1/sessions`
- `GET /api/v1/sessions/{id}`
- `POST /api/v1/sessions/{id}/messages`
- `GET /api/v1/agent-runs/{id}/events`
- `POST /api/v1/agent-runs/{id}/cancel`

Use Server-Sent Events for streaming agent events.

## Simulation API

- `POST /api/v1/simulations`
- `GET /api/v1/simulations/{id}`
- `GET /api/v1/simulations/{id}/results`
- `POST /api/v1/simulations/{id}/cancel`

Simulation requests shall reference immutable input file versions rather than mutable file paths.

## Traceability API

- `GET /api/v1/lineage/files/{version_id}`
- `GET /api/v1/lineage/simulations/{run_id}`
- `GET /api/v1/lineage/agent-runs/{run_id}`

All API requests shall use authenticated identity and enforce authorization.

# 9. Simulator Integration

Implement the Underfill Simulator as the first domain-specific integration.
The simulator shall remain independent of Pi Agent.
Execution flow:

1. Agent selects `run_simulation`.
2. Tool validates inputs and permissions.
3. Job Manager creates a simulation job.
4. Simulator Adapter resolves immutable input files.
5. Simulator Service executes the job.
6. Results are stored through Unified File Storage.
7. Traceability records are committed.
8. Agent and UI receive status and result references.

Initial implementation shall use a Mock Simulator.
The real simulator adapter shall later support GPU execution, structured outputs, timeouts, and version tracking.

# 10. Deployment Architecture

## 10.1 Local Development

Use Docker Compose.
Initial services:

- Frontend
- Backend API
- Agent Worker
- Job Worker
- PostgreSQL
- Redis
- Local S3-compatible test storage
- Mock Simulator

Sandbox execution may require a separate container runtime or manager.
Use local test credentials and synthetic data only.

## 10.2 Production Deployment

Target Kubernetes deployment.
Requirements:

- Separate service identities.
- Kubernetes Secrets or approved enterprise secret management.
- Resource requests and limits.
- Network policies.
- Health checks.
- Persistent storage.
- Centralized logs.
- Metrics and traces.
- Versioned container images.
- Rollback capability.
- CI/CD deployment pipeline.

GPU simulator workloads shall be independently schedulable.
Enterprise authentication, security scans, and infrastructure policies require IT approval.

# 11. Nonfunctional Requirements

## Security

- Enforce RBAC and resource-level authorization.
- Protect secrets and sensitive data.
- Audit privileged actions.
- Restrict sandbox execution.
- Validate file types and sizes.
- Protect against cross-workbench access.
- Prevent unauthorized tool execution.

## Reliability

- Preserve committed file versions across service restarts.
- Recover interrupted jobs where possible.
- Support idempotent writes and job submission.
- Detect storage corruption.
- Avoid silent data loss.

## Maintainability

- Typed API contracts.
- Modular components.
- Automated tests.
- Versioned database migrations.
- Structured logging.
- Architecture Decision Records.
- Clear separation between platform and domain-specific code.

## Performance

Define and measure:

- File read/write latency.
- Chat streaming latency.
- Tool execution overhead.
- Simulation job queue latency.
- Storage packing throughput.
- Concurrent workbench usage.

Numerical performance targets shall be established after baseline testing.

# 12. MVP Acceptance Criteria

**AC-01 — Workbench Management**
Users can create, rename, and switch workbenches. Unauthorized users cannot access private workbench resources.

**AC-02 — Agent Configuration**
Different workbenches can use different approved model, tool, and skill configurations.

**AC-03 — Chat**
Users can send messages, receive streamed responses, view tool activity, and resume sessions.

**AC-04 — File Management**
Users can upload, edit, move, rename, download, and version supported files.

**AC-05 — Result Viewer**
The viewer correctly opens PDF, CSV, MD, HTML, and TXT. HTML content remains sandboxed.

**AC-06 — Small File Storage**
A 10 KB CSV can be written, immediately retrieved, and eventually packed into an S3 object satisfying the minimum-size policy.

**AC-07 — Storage Recovery**
Service interruption during packing does not lose committed file versions.

**AC-08 — Agent File Access**
The agent can read an authorized file through a tool without knowing its physical storage format.

**AC-09 — Simulator Integration**
The agent can submit a mock simulation, monitor status, and retrieve results.

**AC-10 — Traceability**
A simulation result can be traced to exact input file versions, simulator version, tool execution, and agent run.

**AC-11 — Sharing**
Authorized users can access shared resources. Revoked users lose access.

**AC-12 — Deployment**
The complete MVP starts using Docker Compose and passes automated integration tests.

# 13. Implementation Phases

## Phase 0 — Architecture Validation

Deliverables:

- Inspect Pi Agent SDK and extension APIs.
- Verify framework licensing and integration compatibility.
- Define component boundaries.
- Define database schema.
- Define API contracts.
- Define security and storage assumptions.
- Create Architecture Decision Records.

Exit criteria:
Architecture reviewed and integration risks identified.

## Phase 1 — Frontend Foundation

Deliverables:

- Three-column resizable UI.
- Workbench Switcher.
- File Explorer.
- Result Viewer.
- Mock Chat.
- Mock data and navigation.

Exit criteria:
Users can demonstrate all primary UI workflows using mock services.

## Phase 2 — Backend & Pi Agent

Deliverables:

- Backend API.
- PostgreSQL integration.
- Workbench management.
- Agent SDK integration.
- Streaming Chat.
- Tool and Skill Registry.
- Persistent sessions.

Exit criteria:
Users can chat with an agent and execute a mock tool.

## Phase 3 — Storage & Traceability

Deliverables:

- Unified File API.
- Durable staging.
- Small File Packing.
- S3 adapter.
- File versioning.
- Lineage records.
- Storage recovery tests.

Exit criteria:
Files remain accessible and traceable regardless of physical storage state.

## Phase 4 — Simulator & Job Execution

Deliverables:

- Redis/BullMQ job infrastructure.
- Mock Simulator.
- Simulation Tool.
- Job status streaming.
- Result persistence.
- End-to-end lineage.

Exit criteria:
Agent can execute a complete simulation workflow.

## Phase 5 — Security & Sandbox

Deliverables:

- RBAC.
- Workbench resource grants.
- Sandboxed execution.
- Audit logging.
- Security tests.
- Failure recovery.

Exit criteria:
Cross-workbench isolation and sandbox restrictions pass automated tests.

## Phase 6 — Enterprise Deployment

Deliverables:

- Kubernetes manifests or Helm charts.
- CI/CD.
- Secrets integration.
- Observability.
- Production configuration.
- Deployment and rollback documentation.

Exit criteria:
Platform passes company infrastructure and security acceptance requirements.

# 14. Development Rules for the Coding Agent

1. Do not implement the entire platform in one step.
2. Start with Phase 0.
3. Inspect official Pi SDK interfaces before choosing abstractions.
4. Prefer existing maintained libraries over custom implementations.
5. Keep domain-specific simulator logic outside platform core.
6. Define TypeScript interfaces and API schemas before implementing dependent modules.
7. Write unit and integration tests for every phase.
8. Never bypass workbench authorization in backend services.
9. Never use Redis or temporary local files as the sole durable copy of committed data.
10. Do not assume a file is stored as a standalone S3 object.
11. Preserve immutable file versions and lineage.
12. Use synthetic data during local development.
13. Record unresolved architecture decisions.
14. Require approval before major architectural changes.
15. Do not proceed to the next phase until current acceptance criteria pass.

# 15. Initial Repository Structure

```
ai-research-platform/
├── apps/
│   ├── web/
│   └── api/
├── packages/
│   ├── shared-types/
│   ├── agent-runtime/
│   ├── tool-registry/
│   ├── skill-registry/
│   ├── storage/
│   ├── traceability/
│   ├── workbench/
│   └── simulator-adapter/
├── workers/
│   ├── agent-worker/
│   └── job-worker/
├── simulators/
│   └── mock-simulator/
├── infrastructure/
│   ├── docker/
│   └── kubernetes/
├── docs/
│   ├── architecture/
│   ├── api/
│   └── decisions/
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
└── README.md
```

# 16. Immediate Next Action

Begin Phase 0 only.
Study the Pi Agent repository and its official SDK documentation.
Produce:

1. `docs/architecture/pi-integration.md`
2. `docs/architecture/component-architecture.md`
3. `docs/architecture/data-model.md`
4. `docs/architecture/security-boundaries.md`
5. `docs/decisions/initial-adrs.md`
6. `docs/implementation-plan.md`

Identify unsupported assumptions, technical risks, and unresolved decisions.
Do not begin implementation until the architecture review is complete.
