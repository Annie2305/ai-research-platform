# 05: Mock AI Chat

**What to build:** A researcher opens or creates a chat session, sends a message, and watches a scripted mock reply stream in, including tool-call status and results. They can cancel a run, reopen past sessions with full transcript, and see clear `run_active` and `context_exceeded` errors (PR-3.1 to PR-3.8). The mock API streams run events over SSE in the shape the contract defines.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Session list per workbench; create a session; reopen a past session with its full transcript (user, assistant, tool-call, tool-result and interruption entries)
- [ ] Sending a message streams text deltas and tool events over SSE from the mock
- [ ] Cancel stops the stream and the run shows as cancelled
- [ ] Reconnecting after a dropped connection resumes from the last event cursor; an expired cursor falls back to the persisted transcript
- [ ] A second message while a run is active shows the `run_active` error; an oversized message shows `context_exceeded`
- [ ] A viewer has no chat composer (PR-1.4)
- [ ] E2E tests cover streaming, cancel, resume and both errors

## Comments

**2026-11-14 (layout decision by the Product Owner):** The session list ("Chat threads") lives in the **left column, under the File Explorer**, in a vertically resizable split. The thread list collapses to its header, and the split is remembered per user (`arp:layout-sidebar:<userId>`). The three-column layout of PR-6.1 is unchanged. The region exists as `apps/web/components/chat/chat-threads.tsx` with an empty state only. This ticket fills it: list, create and reopen sessions. The transcript and composer stay in the AI Chat column.
