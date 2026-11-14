# Pi Integration

| | |
|---|---|
| **Spec** | [v0.4](../specs/ai-research-platform-spec.md), AR-3 |
| **Status** | Phase 0 deliverable. Accepted with spec v0.4 (signed off 2026-11-13). Changes go through an ADR. |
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

**As built (ticket 10).**
- The user entry is written by the **API**, `committed`, in the transaction that creates the `queued` run (not by the worker at run start). It is durable before the 202 response, and Redis never holds the only copy of a message. The worker then calls `agent.continue()` on the loaded transcript, so Pi emits no event for it.
- The run's **leading system message is not stored**. It is rebuilt from the run's configuration (system prompt and tools) at every run, so each run's prompt comes from its own configuration snapshot (ticket 13), and §9.1 finding 1's "a stored leading system message wins" never applies. Any later system message Pi emits (tool-change declarations) is stored with `entry_kind = system`; the transcript API leaves those out.
- `turn_index` counts Pi turns per session. A run's user entry shares the index of the run's first turn.
- Strings with `\u0000` or unpaired surrogates are stored with each such character replaced by U+FFFD (finding 7). The in-memory run keeps the original; a resumed session sees the replacement.
- `runAgentTurn` lives in `@arp/agent-runtime` (`src/run-turn.ts`); the worker's sink and the transcript store are in `apps/api/src/agent-worker/runner.ts` and `apps/api/src/chat/transcript-store.ts`.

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

| ID | Assumption | Spike / test | Blocks | Result (2026-11-14, Pi 1.5.2, ticket 08) |
|---|---|---|---|---|
| S-1a | Several `Agent` instances run concurrently in one Node process without sharing state. (Instance-scoped state is verified; runtime behaviour isn't.) | Run 20 concurrent scripted runs in one worker and compare transcripts | Phase 2 | **Pass.** 20 runs (thinking, text, tool call, tool result, final answer) with jittered stream and tool timing really overlap, and each transcript, tool input, provider request and `sessionId` stays its own. Each concurrent transcript equals the same run executed alone, ignoring timestamps. Test: `packages/agent-runtime/test/s1a-concurrency.test.ts`. |
| S-1b | `AgentMessage` values (including thinking blocks, images and usage) survive JSON round-trip through JSONB unchanged | Round-trip property test over scripted and recorded provider messages | Phase 2 | **Pass** (at the JSON boundary). Covers scripted transcripts (signed and redacted thinking, user and tool-result images, usage and cost, tool call and result with `details`, error turn, aborted turn, system message with tool declarations), Anthropic and OpenAI responses parsed by pi-ai's real adapters (hand-written from each provider's documented format, not live captures), and 500 generated messages. All are deep-equal after `JSON.parse(JSON.stringify())`, a second round trip is byte-identical, and a new `Agent` resumed from the round-tripped transcript sends the provider exactly the same request. The only JSON effect is that `toolResult.usage: undefined` is dropped. PostgreSQL-specific limits are listed in §9.1. Test: `test/s1b-json-roundtrip.test.ts`. |
| S-1c | `isContextOverflow` recognises the overflow errors of the approved providers | Record one overflow response per approved provider and assert detection | Phase 2 (per provider) | **Pass for the scripted error; per-provider recordings still open.** The scripted overflow error is detected at the end of a full agent run. Error responses in the providers' documented formats are detected after pi-ai's real adapters parse them: Anthropic 400 "prompt is too long", Anthropic 413 `request_too_large`, OpenAI 400 "exceeds the context window". A 429 rate-limit error is not misclassified. **No provider is approved yet**, so no live capture exists. See §9.1 for the list. Test: `test/s1c-context-overflow.test.ts`. |
| S-1d | Aborting during a tool call delivers the abort signal to `execute` and ends with `stopReason: "aborted"` | Scripted test with a blocking tool | Phase 2 | **Pass.** `agent.abort()` during a tool that blocks until aborted fires the tool's `AbortSignal`. The tool's rejection becomes an `isError` tool result, and the run ends with an assistant message with `stopReason: "aborted"`. This also holds with pi-ai's real Anthropic adapter as the stream function (no second HTTP request is made), and when aborting while the model is streaming (no tool runs). Test: `test/s1d-abort.test.ts`. |

### 9.1 Spike findings that refine this document

These were verified by running Pi 1.5.2 in the ticket 08 spikes. None of them contradicts ADR-012 or ADR-013, but tickets 09 and 10 (and the transcript store) must account for them.

1. **The transcript contains system messages.** `Agent` turns `initialState.systemPrompt` and `tools` into a leading `SystemMessage` (`role: "system"`, with `toolsAdded`) inside `state.messages`, unless `messages` already starts with one. The loop can also insert later system messages that declare tool changes. `Message` is `SystemMessage | UserMessage | AssistantMessage | ToolResultMessage`.
   - **Consequence:** `session_transcript_entries.entry_kind` needs a `system` kind, or the store must decide deliberately how system messages are persisted.
   - On resume, a persisted leading system message wins over `initialState.systemPrompt`: `createMutableAgentState` in `agent.js` adds a system message only when `messages[0]` isn't one. Changing the prompt or skills for a later run therefore means appending a system message, not passing a new `systemPrompt`.
2. **`stopReason: "aborted"` comes from the stream function.** After an aborted tool returns, the loop makes one more provider call with the already-aborted signal. The `aborted` message is produced by the stream function honouring `options.signal`.
   - pi-ai's adapters do this (verified for Anthropic through the real adapter, with a hand-written fixture as input). The scripted stream function does too.
   - Any custom `StreamFn` must also do this.
   - The aborted tool's result is a normal `isError` `toolResult`, so its tool call is *not* left dangling.
3. **Default `toolExecution` is `"parallel"`.** Setting `"sequential"` explicitly (§4) is required, not cosmetic. `createRunAgent` fixes it.
4. **`streamFn` is typed as required, but omitting it at runtime falls back to `getDefaultStreamFn()`.** `createRunAgent` always passes one.
5. **`identity` must be explicit for `none`.** The loop merges `identity` over `DEFAULT_AGENT_IDENTITY` (Pi attribution). `none` is sent as `{ attribution: null }`, and `pi-default` sends `PI_ATTRIBUTION` (verified).
6. **Silent overflow.** When given a `contextWindow`, `isContextOverflow` also returns `true` for successful messages whose `usage.input` exceeds the window, and for zero-output `length` stops. The platform only fails a run when `stopReason === "error"` as well (`isContextOverflowFailure`), as §6.4 already specifies.
7. **JSONB limits outside the JSON round trip (not yet tested; no database until ticket 09).** PostgreSQL `jsonb` rejects the `\u0000` code point and unpaired surrogate escapes in strings, which model or tool text can contain. It also reorders object keys, which is harmless because Pi reads by key. The transcript store must test these and handle them, for example by rejecting or escaping them before insert.
8. **Other refinements.**
   - pi-ai's Anthropic adapter turns `redacted_thinking` into `{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true, thinkingSignature }`.
   - Final assistant messages and tool results carry `durationMs`.
   - Assistant messages carry `thinkingLevel`, `responseModel` and `rawStopReason`.
   - Message `partial` objects passed in `message_update` share their content arrays with the final message, so publishers must copy deltas, not hold references.

**Providers that still need a recorded overflow fixture (S-1c).** No provider is approved for the platform yet: the catalogue and D-01 are open. When a provider is approved, capture one real overflow response from it and add it to `packages/agent-runtime/test/fixtures/recorded.ts`.
- **Covered by format fixtures (a live capture is still needed):**
  - Anthropic (`anthropic-messages`)
  - OpenAI (`openai-completions`; `openai-responses` not exercised)
- **Not exercised at all:**
  - Azure OpenAI (`azure-openai-responses`)
  - Amazon Bedrock (`bedrock-converse-stream`)
  - Google Gemini and Vertex (`google-generative-ai`, `google-vertex`)
  - Mistral (`mistral-conversations`)
  - Any OpenAI-compatible self-hosted endpoint (vLLM, llama.cpp, and similar). pi-ai documents that silent truncation cannot be detected for some of these.

If any spike fails, the issue is escalated as an architecture change (dev rule 14). The fallbacks are:
- S-1a: one worker process per concurrent run.
- S-1b: store `AgentMessage` with a versioned envelope plus a normaliser.

## 10. Change log

| Date | Pi version | Change |
|---|---|---|
| 2026-11-13 | 1.5.2 | Initial verification and pin |
| 2026-11-14 | 1.5.2 | Spikes S-1a to S-1d run as regression tests in `@arp/agent-runtime` (ticket 08). All pass; S-1c per-provider captures await provider approval. Findings in §9.1. |
| 2026-11-14 | 1.5.2 | Ticket 10: `runAgentTurn` and the development model in `@arp/agent-runtime`; the ESLint boundary rule (`npm run lint`) replaces the interim test as the primary guard. As-built persistence notes in §6.2. |
| 2026-11-14 | 1.5.2 | Ticket 13: catalogue models bound to one pi-ai adapter by `pi_model.api` (`createProviderModel`: `openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`), key resolved per request from a server-side `env:` reference, transport retries (`maxRetries` 3) only for requests that produced no output. Skills rendered by `renderSystemPrompt` (§7). Verified live with Google `gemma-4-26b-a4b-it`. |
