/**
 * Test support for agent runs: the scripted LLM provider (pi-integration §8) and replay of
 * recorded provider HTTP responses. Import from `@arp/agent-runtime/testing`, never from
 * production code.
 */
export {
  createScriptedStreamFn,
  scriptedModel,
  type Script,
  type ScriptedBlock,
  type ScriptedRequest,
  type ScriptedResponse,
  type ScriptedStreamFn,
  type ScriptedStreamOptions,
} from "./scripted-stream.ts";
export { createReplayFetch, sseBody, type RecordedResponse, type ReplayFetch, type ReplayRequest } from "./replay-fetch.ts";
