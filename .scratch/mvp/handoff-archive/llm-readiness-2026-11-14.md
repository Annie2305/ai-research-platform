# LLM readiness and live smoke evidence — 2026-11-14

## Ticket state

Checked the ticket acceptance checkboxes, comments, handoff and current implementation.
Tickets 01–06, 08–10 and 37 have all acceptance checkboxes complete. D-07 is decided;
ticket 07 remains partially open for D-09 (Library caps). Ticket 09's stale Docker-blocked
status was corrected using its existing Compose verification comment. Tickets 11–14,
15–36 and 38 still have unchecked acceptance criteria. Phase 2 is in progress, not complete.
The handoff's earlier “no Docker” paragraphs are superseded by its final update.

## Assessment

A bounded real-provider smoke test using synthetic data is appropriate now: ticket 08
validated the runtime seam and ticket 10 implemented the streaming/tool/transcript loop.
This does not establish full MVP readiness. Cancellation/repair (11), context admission (12),
approved models and immutable configuration snapshots (13) remain outstanding.
The running worker still resolves a scripted development model; UI provider selection is not implemented.

The existing PR-2.1/2.3 and ticket 13 already require approved model/provider selection.
The owner's internal-only deployment requirement is recorded in ticket 13's comments.
Public Google access in this test is development-only authorization, not production approval.

## Executed checks

| Check | Result |
| --- | --- |
| `npm run test -w @arp/agent-runtime` | 34/34 passed |
| `npm run lint` | Passed |
| Git ignores `api-key.rtf` | Verified with `git check-ignore` |
| Initial sandbox request | DNS denied/unavailable; rerun with network approval |
| Live Google `gemini-2.5-flash` | Provider returned 404: model no longer available to new users; recommended `gemini-3.8-flash` |
| Live Google `gemini-3.8-flash` | First run cancelled by the 45-second test timeout; zero text deltas, tool calls or reported tokens |

**Live smoke has not passed.** The second result alone does not distinguish service latency,
model access or adapter/protocol issues. It does not prove a bad key. No successful tool-call
or resumed live conversation was observed. Zero reported usage is not a billing guarantee.
The existing deterministic tests remain synthetic, not live provider captures.

## Reproduce

From the repository root:

```sh
GOOGLE_API_KEY_FILE=api-key.rtf node --import tsx packages/agent-runtime/scripts/live-google-smoke.mjs
```

Alternatively supply `GOOGLE_API_KEY` through the process environment. Override the model
with `GOOGLE_SMOKE_MODEL`. The default follows Google's actual error response above.
No secret is embedded in the script. RTF parsing uses macOS `textutil`; plain text and
environment-variable inputs are also supported. Local credential files are gitignored.

This opt-in script does not run during `npm test`. It limits a run to 45 seconds, at most
four provider requests across both turns, 512 output tokens per request and no configured
retries. It sends only synthetic prompts and a synthetic read-only tool result (37), then
checks streaming, exactly one tool call, JSON-round-tripped history and the follow-up answer
(42). The sink is in memory: this does not test PostgreSQL, Redis, browser SSE or UI selection.
It does not read workbench data or expose file/shell tools to the LLM. Raw wire captures are
not saved. Credentials are redacted from printed errors and checked against the transcript.

Next diagnostic: verify a minimal text request for an account-enabled Google model, then
compare the same request through the pinned Pi Google adapter before rerunning the tool loop.
Continue tickets 11 and 12, then implement provider/catalogue selection in 13.
