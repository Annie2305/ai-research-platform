# 08: Pi runtime spikes S-1a to S-1d

**What to build:** Verify the four Pi runtime assumptions behind ADR-012 and ADR-013 against the pinned pi-agent-core and pi-ai 1.5.2: concurrent Agents in one process, AgentMessage JSON round-trip, context-overflow detection, and abort reaching a running tool. Each spike stays as a regression test. A failure is escalated as an architecture change, not worked around.

**Blocked by:** 06 Phase 1 exit

**Status:** ready-for-agent

- [x] S-1a: 20 concurrent scripted runs in one process produce independent, correct transcripts
- [x] S-1b: AgentMessages from scripted and recorded provider output survive JSON round-trip unchanged
- [x] S-1c: the scripted overflow error is detected; a note lists which approved providers still need recorded fixtures
- [x] S-1d: aborting during a blocking tool delivers the abort signal to the tool and ends with stopReason aborted
- [x] Results recorded in the Pi integration document's spike table; any failure escalated before further Phase 2 work

## Comments

**2026-11-14 (complete):** All four spikes pass against the pinned Pi 1.5.2. No escalation is needed. Results are in `docs/architecture/pi-integration.md` §9 (spike table), with the API findings in §9.1.

- **Package `@arp/agent-runtime`** (`packages/agent-runtime/`), the only importer of `@earendil-works/*`, with pi-agent-core, pi-ai and pi-schema pinned at exactly 1.5.2. I reviewed the earlier scaffold (`package.json`, `tsconfig.json`, lockfile) and kept it unchanged.
  - `.` exports `createRunAgent`, which applies the §4 defaults: `toolExecution: "sequential"`, `identity` from the attribution setting, a required `streamFn`, `sessionId`, `getApiKey`, `beforeToolCall` and `convertToLlm`, and no `transformContext`.
  - It also exports `parseProviderAttribution`, so `AGENT_PROVIDER_ATTRIBUTION` is required, has no default, and accepts only `none` or `pi-default`.
  - It also exports `isContextOverflowFailure`, which requires `stopReason === "error"` together with `isContextOverflow`.
  - `./testing` exports the scripted `StreamFn` (`createScriptedStreamFn`, `scriptedModel`). It uses the real `AssistantMessageEvent` vocabulary, honours abort, and never throws. It also exports `createReplayFetch` and `sseBody`, which replay recorded HTTP responses through pi-ai's real adapters via their `fetch` option, with no network.
- **Spike tests** (permanent regression tests in `packages/agent-runtime/test/`): `s1a-concurrency`, `s1b-json-roundtrip`, `s1c-context-overflow`, `s1d-abort`. Also `run-agent` (attribution and defaults) and `import-boundary`.
- **Decisions:**
  - (1) The "recorded" provider output consists of wire-format fixtures I wrote from the Anthropic and OpenAI streaming and error formats. They are not live captures: the ticket forbids network calls and no provider is approved. They still run through pi-ai's real adapter code.
  - (2) No ESLint exists in the repo, so I left the `no-restricted-imports` lint rule to ticket 10, which owns it. In the meantime, `test/import-boundary.test.ts` fails if any other workspace imports or depends on `@earendil-works/*`.
  - (3) For S-1b, "unchanged" means deep-equal plus a byte-identical second round trip plus an identical provider request on resume. JSON drops `toolResult.usage: undefined`, and the test pins that as the only such key.
- **Follow-ups for later tickets** (§9.1):
  - The Pi transcript contains `system` messages, which `entry_kind` lacks.
  - `stopReason: "aborted"` depends on the stream function honouring the signal.
  - Pi's default `toolExecution` is `parallel`.
  - PostgreSQL `jsonb` rejects `\u0000` and unpaired surrogates (the transcript store must handle these).
  - S-1c still needs one live overflow capture per provider once providers are approved.
- **Evidence:**

| Command | Result |
|---|---|
| `npx vitest run` in `packages/agent-runtime`, 6 runs in a row | 27/27 passed each time |
| `npm test` (all workspaces) | mock-api 41/41 and agent-runtime 27/27 passed |
| `npm run typecheck` | exit 0 for shared-types, mock-api and agent-runtime |

`npm run typecheck` fails in `@arp/web` **only** because of macOS sync-conflict duplicates in gitignored build output (`apps/web/.next/types/routes.d 2.ts` and other `* 2.*` files, dated 2026-11-13, not created by this ticket). I left them in place. `tsc` with the web config while excluding `* 2.ts` exits 0. Deleting those duplicates (or rebuilding `.next`) restores a clean `npm run typecheck`.


- 2026-11-14 (independent review, Opus 5.5): **Approve with notes**, no defects. 27/27 twice. Follow-ups, none blocking: (1) S-1a's overlap assertion (`test/s1a-concurrency.test.ts:82`, `startsBeforeFirstEnd > 1`) passes trivially and would not catch a global lock inside Pi; assert instead that one run's provider request or tool execution is logged between two of another run's. (2) S-1b's `KNOWN_UNDEFINED` (`test/s1b-json-roundtrip.test.ts:38`) allows `usage: undefined` on any role, not only `toolResult`. (3) The spike table and §9.1 now say the provider fixtures are hand-written (fixed in the docs). Follow-ups 1 and 2 are handed to ticket 10, which works in the same package.
