# 39: Company LLM gateway through LiteLLM

**What to build:** Run the agent against the company's internal LLM endpoint. Product Owner, 2026-11-14: it is OpenAI-compatible, reached through **LiteLLM**, and needs **a special HTTP header**. Register it as a catalogue model with `pi_model.api: "openai-completions"`, the gateway origin in `MODEL_ENDPOINT_ALLOWLIST`, and send the extra header on every request.

**Blocked by:** 13 Agent configuration snapshots. Needs from the Product Owner: the gateway URL, the header name, and whether its value is a secret.

**Status:** needs-info

- [ ] A catalogue entry can declare extra request headers. Today `validatePiModel` rejects `pi_model.headers`, because headers could smuggle credentials. Add a separate field, for example `request_headers: { name: { secret_ref } | { value } }`. Secret values resolve like `secret_ref` (`env:MODEL_SECRET_*`), are redacted, and are never returned.
- [ ] The worker sends the header through pi-ai's `headers` stream option. Verify with the fake gateway in `apps/api/test/agent-config.test.ts`: the header arrives, its secret value appears in no response, row, event or log.
- [ ] Works with `MODEL_ENDPOINT_ALLOWLIST` set (internal-only), with no fallback to a public provider
- [ ] Optional: an opt-in live test against the real gateway, like `live-google.test.ts`

## Comments

- 2026-11-18: The Product Owner doesn't know the gateway URL, header name or secrecy yet; left blank to fill in later. Stays needs-info.
