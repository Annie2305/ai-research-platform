# Pi Integration

| | |
|---|---|
| **Spec** | [v0.4](../specs/ai-research-platform-spec.md), AR-3 |
| **Status** | Phase 0 deliverable, draft for owner sign-off |
| **Date** | 2026-11-13 |
| **Resolves** | R-01, R-02, R-03, R-05, R-06, R-07, R-08, R-09, R-25 |
| **Related ADRs** | ADR-012, ADR-013, ADR-014, ADR-019, ADR-021, ADR-022 |

## 1. Verification basis

Every Pi fact in this document was read from the **published 1.5.2 type declarations** (package tarballs; nothing executed) or the upstream docs, on 2026-11-13. Statements that haven't been verified are marked **[Assumption]** and listed with a spike that confirms them (§9).

| Fact | Source |
|---|---|
| Packages are published under `@earendil-works/*`, version **1.5.2** (2026-11-10), licence **MIT**, repository `earendil-works/pi`. The `@mariozechner/*` names are **deprecated**. | `npm view` |
| `pi-agent-core` 1.5.2 depends on exactly `@earendil-works/pi-ai` 1.5.2 and `@earendil-works/pi-schema` 1.5.2. | `package.json` |
| Everything in §3 to §8 | `pi-agent-core` `agent.d.ts`, `types.d.ts`, `stream-fn.d.ts`; `pi-ai` `types.d.ts`, `utils/event-stream.d.ts`, `utils/overflow.d.ts` |

## 2. Package selection (ADR-012)

| Package | Version | Use |
|---|---|---|
| `@earendil-works/pi-agent-core` | **1.5.2 (exact)** | The agent loop: `Agent`, tools, events, abort |
| `@earendil-works/pi-ai` | **1.5.2 (exact)** | Model types, providers, streaming, `isContextOverflow`, usage and cost |
| `@earendil-works/pi-schema` | **1.5.2 (exact)** | Transitive dependency of agent-core. Tool parameter schemas are written as plain JSON Schema. |

**Explicitly excluded from the dependency graph:**
- **`pi-coding-agent`.** It's a CLI and SDK centred on the local filesystem: it defaults to `process.cwd()`, `~/.pi/agent`, `auth.json`, JSONL session files and the built-in `read`/`bash`/`edit`/`write` tools.
- **`pi-durable`.** It's experimental ("The API changes without notice") and has no PostgreSQL backend.
- **`pi-tui`, `chord`, `pi-mcp`.** Not used.

**Pinning rule (R-09).** Exact versions only, no caret or tilde ranges, with the lockfile committed. Upgrading Pi is a deliberate change: it re-runs the full agent integration suite (seam 1) and needs an entry in this document's change log.

## 3. Integration boundary

The `agent-runtime` package is the **only** package allowed to import `@earendil-works/*`. This is enforced by a lint rule (`no-restricted-imports`) across the repository. Other modules see platform types only.

`agent-runtime` exposes three operations:

- `runAgentTurn(runContext, signalSource)`
  - Builds an `Agent` for one run.
  - Executes the user's prompt.
  - Publishes events.
  - Persists the transcript.
  - Resolves when the run reaches a terminal state.
- `projectTranscript(entries)`
  - Converts persisted transcript entries into the UI read model.
- `validateConfigSnapshot(snapshot)`
  - Checks that a snapshot is buildable: the model resolves in pi-ai, and tool schemas compile.

`runContext` holds:
- the run ID, session ID, workbench ID and acting user,
- the config snapshot (ADR-014),
- the persisted transcript (ADR-013),
- the tool implementations bound to the run (built by `tool-registry`),
- the event sink (Redis Streams publisher), and
- the transcript store.

## 4. Building an `Agent` for a run

A new `Agent` instance is created **per agent run** and discarded afterwards. No `Agent` is shared between runs or sessions.

| `AgentOptions` field (verified) | Platform value |
|---|---|
| `initialState.systemPrompt` | The platform base prompt, plus workbench context, plus rendered skills (§7) |
| `initialState.model` | The pi-ai `Model` object stored in the catalogue entry the snapshot references (R-07) |
| `initialState.thinkingLevel` | Taken from the snapshot parameters |
| `initialState.tools` | `AgentTool[]` built from the snapshot's enabled tool IDs and versions (§5) |
| `initialState.messages` | The persisted transcript for the session (§6), after repair |
| `streamFn` (**required**) | Production: a pi-ai `Models` collection holding only the provider for the snapshot's catalogue entry, `streamSimple` bound to it. Tests: the scripted stream function (§8). |
| `getApiKey(provider)` | Resolves the catalogue entry's `secret_ref` from the secret store, per request. Never cached in the transcript or logs. |
| `beforeToolCall` | The central authorisation hook (security-boundaries I-2). Returns `{ block: true, reason }` on denial, on a disabled tool, or when cancellation has been requested. |
| `afterToolCall` | Not used in the MVP |
| `toolExecution` | **`"sequential"`** (R-08). Tool calls in one assistant message run one at a time, so there are no races on the same path and tool-execution records are deterministic. |
| `sessionId` | The platform session ID, forwarded to providers for cache-aware backends |
| `identity` | Set **explicitly** from the `AGENT_PROVIDER_ATTRIBUTION` configuration. See §4.1. |
| `transformContext`, `convertToLlm` | `transformContext` isn't used: the context policy is fail-fast (§6.4). `convertToLlm` maps the platform's custom `platform_interruption` message (§6.3) into a user message. All other messages pass through unchanged. |
| `setDefaultStreamFn` (process-global) | **Never called** (R-08). |

### 4.1 Provider attribution (open enterprise-policy decision)

Pi merges `identity` over `DEFAULT_AGENT_IDENTITY = { attribution: PI_ATTRIBUTION }` and sends attribution headers to providers unless told `{ attribution: null }` (verified in `agent.d.ts`). The platform **does not assume the default is approved**:

- `AGENT_PROVIDER_ATTRIBUTION` is a **required** configuration value: `none` or `pi-default`. There's no implicit default.
- The agent-worker refuses to start if the value is unset.
- Compose and CI set it to `none`, which sends no attribution headers and makes no policy claim.
- The production value is **open decision D-01** (enterprise policy).

## 5. Tools

Each platform tool is turned into a pi-agent-core `AgentTool`. The verified shape is:

```ts
// excerpt of the verified AgentTool interface (pi-agent-core 1.5.2)
interface AgentTool<TParameters, TDetails> {
  name; description; parameters /* JSON Schema */; label;
  execute(toolCallId, params, signal?: AbortSignal, onUpdate?): Promise<AgentToolResult<TDetails>>;
  replay?: "never" | "safe";        // recovery policy when intent is durable but outcome unknown
  executionMode?: "sequential" | "parallel";
}
```

**Platform rules:**
- `parameters` is the tool's published input schema ([agent-tools.md](../api/agent-tools.md)), compiled once per tool version.
- `execute` always:
  1. receives the run's `AbortSignal` and honours it,
  2. creates or updates its `tool_executions` row,
  3. authorises every resource it touches, and
  4. returns bounded content.
- Failures are thrown, or returned with `isError: true`, as the interface requires.
- Side-effecting tools (`write_file`, `run_python`, `run_simulation`) declare `replay: "never"`. Read-only tools declare `replay: "safe"`.
- No Pi built-in tool exists in `pi-agent-core`, which satisfies AR-3.4.

## 6. Session persistence and recovery (ADR-013, resolves R-02)

### 6.1 Authoritative state

The **pi-agent-core transcript (`AgentMessage[]`)** is the authoritative session state. It's stored in PostgreSQL as an append-only, ordered sequence of transcript entries (`session_transcript_entries`; see [data-model.md](./data-model.md)). Each entry holds exactly one `AgentMessage` as JSONB, along with:
- `seq` (monotonic per session),
- `run_id`,
- `turn_index`,
- `entry_kind`: `user | assistant | tool_result | platform_interruption`, and
- `status`: `provisional | committed | repaired`.

The UI-facing `messages` table from v0.2 becomes a **read-model view** over transcript entries. It isn't a separate source of truth.

### 6.2 Write points (verified events)

| Pi event (verified) | What the agent-worker writes |
|---|---|
| Run start, before `agent.prompt()` | The user message entry (`committed`) in the same transaction that moves the run to `running` |
| `message_end` with an assistant message | The assistant entry as **`provisional`**. It may contain `toolCall` blocks whose results don't exist yet. |
| `tool_execution_start` / `tool_execution_end` | The `tool_executions` row for that call (status, timing, result summary). No transcript entry yet. |
| `turn_end { message, toolResults }` | In **one transaction**: append a `tool_result` entry for each `ToolResultMessage`, then mark all of the turn's entries `committed` |
| `agent_end` (listener awaited before idle, verified) | The run's terminal status and usage, and the stream terminal event |

Token deltas (`message_update`) go only to the Redis Stream (ADR-008).

### 6.3 Interrupted turns: repair before reuse

A turn is *interrupted* if the run ends (`cancelled`, `failed`, `worker_lost`) while that turn still has `provisional` entries. Before the transcript is loaded into `initialState.messages` for the next run, the transcript store **repairs** it:

1. For each `toolCall` in a provisional assistant entry that has no matching tool result, append a synthetic `ToolResultMessage` with `isError: true`. Its text comes from the `tool_executions` row:
   - succeeded: "completed, outputs: …" with references;
   - not started: "not executed (run interrupted)";
   - unknown: "interrupted, outcome unknown; see tool execution {id}".
2. Append one `platform_interruption` entry (a custom `AgentMessage`; `convertToLlm` maps it to a user message): "The previous turn was interrupted ({reason}) …".
3. Mark the turn's entries `repaired`.

Repair is idempotent and never deletes or rewrites existing entries. That keeps **all** tool calls, tool results and interrupted turns in the persisted transcript for audit, and keeps the transcript valid for providers.

Cancellation (`agent.abort()`) produces an assistant message with `stopReason: "aborted"` (verified `StopReason`). The same repair rule applies to any tool calls left without results.

### 6.4 Context window: fail fast (ADR-019, resolves R-06)

There's no truncation, summarisation or compaction in the MVP.

1. **Admission check (API, before the run is created).** If `last_input_tokens + estimate(new_message) + model.maxTokens > model.contextWindow`, the message is rejected with HTTP 409 `context_exceeded`, and no run is created.
   - `last_input_tokens` is `usage.input` from the session's most recent assistant message.
   - `estimate` is UTF-8 bytes ÷ 3, a conservative estimate [P].
2. **Runtime detection (worker).** If an assistant message ends with `stopReason: "error"` and pi-ai's `isContextOverflow(message, model.contextWindow)` (verified export) returns `true`:
   - the run fails with `failure_code = context_exceeded`,
   - the turn is repaired (§6.3), and
   - the SSE `run_failed` event carries `code: "context_exceeded"`.
3. The user is told to start a new session. The UI shows context usage from `usage`.

## 7. Skills: rendered by the platform (ADR-021, resolves R-03)

Pi's `pi-coding-agent` skills are loaded from directories, and the model reads `SKILL.md` on demand through the built-in `read` tool (verified: `formatSkillsForPrompt` lists name, description and **path** only). That doesn't work here, because built-in tools are excluded. So the platform renders skills itself:

- A skill version is registered from a version-controlled bundle:
  - `SKILL.md` with frontmatter `name`, `description` and `allowed-tools`,
  - optional **text** resources.

  It's stored immutably with `content_sha256` (AR-5.2).
- `allowed-tools` from the Agent Skills frontmatter **is** the skill's required-tools list (PR-2.4).
- At run start, the enabled skill versions in the snapshot are rendered into the system prompt, each as `<skill name="…" version="…">…body and text resources…</skill>` inside a `<skills>` block, after the base prompt and workbench context.
- Caps are enforced **when a config snapshot is created**, not at run time: ≤ 32 KiB per skill and ≤ 96 KiB total rendered [P]. Binary resources and on-demand loading of resources are out of scope for the MVP.

## 8. Scripted LLM provider for tests (R-25)

The scripted provider is a `StreamFn` built on pi-ai's `createAssistantMessageEventStream()` (verified: `push(event)`, `end(result)`). It replays a fixture script, for example "say X; call tool T with arguments A; then say Y", using the verified `AssistantMessageEvent` vocabulary (`text_delta`, `toolcall_start/delta/end`, `done`, `error`). Fixtures can also emit an `error` with an overflow-shaped message to exercise §6.4. It's injected through `streamFn`; no mocking framework is used (ADR-006).

## 9. Assumptions and Phase 0 / Phase 2 spikes

| ID | Assumption | Spike / test | Blocks |
|---|---|---|---|
| S-1a | Several `Agent` instances run concurrently in one Node process without sharing state. (Instance-scoped state is verified; runtime behaviour isn't.) | Run 20 concurrent scripted runs in one worker and compare transcripts | Phase 2 |
| S-1b | `AgentMessage` values (including thinking blocks, images and usage) survive JSON round-trip through JSONB unchanged | Round-trip property test over scripted and recorded provider messages | Phase 2 |
| S-1c | `isContextOverflow` recognises the overflow errors of the approved providers | Record one overflow response per approved provider and assert detection | Phase 2 (per provider) |
| S-1d | Aborting during a tool call delivers the abort signal to `execute` and ends with `stopReason: "aborted"` | Scripted test with a blocking tool | Phase 2 |

If any spike fails, the issue is escalated as an architecture change (dev rule 14). The fallbacks are:
- S-1a: one worker process per concurrent run.
- S-1b: store `AgentMessage` with a versioned envelope plus a normaliser.

## 10. Change log

| Date | Pi version | Change |
|---|---|---|
| 2026-11-13 | 1.5.2 | Initial verification and pin |
