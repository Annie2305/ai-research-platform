# 12: Context window fail-fast

**What to build:** Oversized conversations fail fast with a structured `context_exceeded` error: rejected at admission before a run is created, or failed at run time when the provider reports overflow. No truncation or compaction (ADR-019, AC-18).

**Blocked by:** 10 Agent chat tracer bullet

**Status:** ready-for-agent

- [x] Admission check rejects an oversized message with 409 `context_exceeded` and creates no run
- [x] A scripted overflow during a run fails it with `context_exceeded`, repairs the turn, and sends the code over SSE
- [x] The session shows context usage

## Comments

**2026-11-14 (complete):** Every acceptance check passes. Built together with ticket 11.

- **Admission** (`Chat.sendMessage`): `last_input_tokens + ceil(UTF-8 bytes / 3) + maxTokens > contextWindow` returns 409 `context_exceeded` with the numbers in `details`, creates no run and appends no entry. `last_input_tokens` comes from the latest finished run with a real measurement (> 0). If the latest finished run failed with `context_exceeded`, the session is refused outright: ADR-019 says to start a new session.
- **Runtime overflow:** `isContextOverflowFailure` fails the run with `context_exceeded`, the errored turn stays provisional and is repaired in the terminal transaction, and SSE `run_failed` carries the code.
- **Context usage:** `last_input_tokens` is now input + cache read + cache write of the last *successful* assistant message (Fable 5.2 review: errored and aborted messages report 0, and cached tokens were missed). The session shows it (`context-usage`); E2E checks "199,000 of 200,000 tokens".
- **Tests:** admission rejection with no run or entry (`chat.test.ts`), runtime overflow repaired and the session then refused, zero usage not hiding the last measurement (`agent-runner.test.ts`), E2E near-full context rejected in the UI with the draft kept, then a new chat works.
- Limits come from `DEVELOPMENT_MODEL_LIMITS` until ticket 13 resolves the model from the snapshot.
