# 05: Mock AI Chat

**What to build:** A researcher opens or creates a chat session, sends a message, and watches a scripted mock reply stream in, including tool-call status and results. They can cancel a run, reopen past sessions with full transcript, and see clear `run_active` and `context_exceeded` errors (PR-3.1 to PR-3.8). The mock API streams run events over SSE in the shape the contract defines.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [x] Session list per workbench; create a session; reopen a past session with its full transcript (user, assistant, tool-call, tool-result and interruption entries)
- [x] Sending a message streams text deltas and tool events over SSE from the mock
- [x] Cancel stops the stream and the run shows as cancelled
- [x] Reconnecting after a dropped connection resumes from the last event cursor; an expired cursor falls back to the persisted transcript
- [x] A second message while a run is active shows the `run_active` error; an oversized message shows `context_exceeded`
- [x] A viewer has no chat composer (PR-1.4)
- [x] E2E tests cover streaming, cancel, resume and both errors

## Comments

**2026-11-14 (layout decision by the Product Owner):** The session list ("Chat threads") lives in the **left column, under the File Explorer**, in a vertically resizable split. The thread list collapses to its header, and the split is remembered per user (`arp:layout-sidebar:<userId>`). The three-column layout of PR-6.1 is unchanged. The region exists as `apps/web/components/chat/chat-threads.tsx` with an empty state only. This ticket fills it: list, create and reopen sessions. The transcript and composer stay in the AI Chat column.

**2026-11-14 (complete):** Every acceptance check passes.

- Mock (`apps/mock-api/src/chat.ts`): contract routes for sessions, transcript, messages, agent runs, cancel and SSE events. Sessions are private to their creator (others get `not_found`); viewers can't create sessions or send (`forbidden`). A scripted run emits `run_started`, `text_delta`, `tool_call_started`/`finished` and `run_finished`, with event cursors as SSE `id`s; `Last-Event-ID` resumes; an unknown or expired cursor gets `cursor_expired` first. Admission returns `run_active` (one active run per session) and `context_exceeded` (mock window 8,000 tokens, estimated at 4 characters per token). Cancel is idempotent, ends `cancelled`, repairs the interrupted turn and appends a `platform_interruption` entry; cancelling a finished run gives `run_terminal`. Disconnects never cancel. Script triggers `/drop` and `/expire` drop the stream mid-run (and expire cursors) to exercise resume. `MOCK_RUN_STEP_MS` sets the pace (default 120, E2E 60). Seed adds a past session with every entry kind and a repaired turn.
- UI: Chat threads (left column) lists, creates and reopens sessions. AI Chat renders the transcript (user, assistant as safe Markdown, tool cards with status and result, interruption notes), streams live runs with `EventSource` (which reconnects with `Last-Event-ID` by itself), falls back to the run's persisted state on `cursor_expired`, reattaches when reopening a session mid-run, and shows context usage. The composer stays usable during a run, so `run_active` and `context_exceeded` show inline without losing the draft. Viewers get no composer.
- Tests: `npm test` 39/39 (6 new), `npm run test:e2e` 50/50 (8 new in `tests/e2e/chat.spec.ts`), typecheck exit 0. Two full E2E runs in a row passed.
- Also in this commit: restored the ticket 02 E2E tests that a test-file edit had dropped, and made the AC-05 navigation check ignore same-URL events.
