import type { PlatformTool } from "@arp/agent-runtime";

/**
 * The Phase 2 mock tool (R-21: Phase 2 has no file tools). It touches nothing and returns canned notes for a query,
 * so the chat path (tool events, tool_executions rows, tool results in the transcript) can be exercised end to end.
 *
 * Ticket 13 plugs in here: the tool registry builds the run's tools from the snapshot's enabled tool IDs and versions
 * (agent-tools.md); this fixed list goes away.
 */
export const MOCK_TOOL_ID = "mock_lookup";
export const MOCK_TOOL_VERSION = "1.0.0";

/** Content returned to the model is bounded (AR-3.7). */
const MAX_QUERY = 200;

export function mockLookupTool(options: { delayMs?: number } = {}): PlatformTool {
  return {
    name: MOCK_TOOL_ID,
    version: MOCK_TOOL_VERSION,
    label: "Mock lookup",
    description: "Development mock tool: returns canned notes for a query. Reads and writes nothing.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: MAX_QUERY } },
      required: ["query"],
      additionalProperties: false,
    },
    replay: "safe",
    execute: async (args, { signal }) => {
      if (signal?.aborted) throw new Error("cancelled");
      if ((options.delayMs ?? 0) > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, options.delayMs);
          const onAbort = () => { clearTimeout(timer); reject(new Error("cancelled")); };
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) onAbort();
        });
      }
      const query = String(args.query).slice(0, MAX_QUERY);
      const notes = [`"${query}" matches 3 mock notes`, "note-1: synthetic data only", "note-2: no files were read"];
      return { text: notes.join("; ") + ".", details: { hits: 3, query } };
    },
  };
}
