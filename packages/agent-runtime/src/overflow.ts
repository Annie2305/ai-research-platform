/**
 * Runtime context-overflow detection (pi-integration §6.4 step 2, ADR-019).
 */
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";

/**
 * True when an assistant message is a provider context-overflow failure: it ended with
 * `stopReason: "error"` and pi-ai's `isContextOverflow` recognises it.
 *
 * The `stopReason` check matters: given a context window, `isContextOverflow` also reports
 * "silent" overflow on successful messages (`usage.input` above the window, z.ai style) and
 * zero-output `length` stops (Xiaomi MiMo style). Those runs did not fail, so the platform does
 * not turn them into `context_exceeded` failures.
 */
export function isContextOverflowFailure(message: AssistantMessage, contextWindow: number): boolean {
  return message.stopReason === "error" && isContextOverflow(message, contextWindow);
}
