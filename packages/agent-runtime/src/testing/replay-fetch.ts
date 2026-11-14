/**
 * Replays recorded provider HTTP responses through pi-ai's real provider adapters.
 *
 * pi-ai adapters accept a `fetch` option (`ProviderRequestOptions.fetch`). Passing this replay
 * function lets a test drive the real Anthropic or OpenAI adapter code with a stored response
 * body, with no network access.
 */

export interface RecordedResponse {
  status: number;
  /** Response headers. `content-type` defaults to `text/event-stream` for 2xx and `application/json` otherwise. */
  headers?: Record<string, string>;
  body: string;
}

export interface ReplayRequest {
  url: string;
  method: string;
  body: string | undefined;
}

export interface ReplayFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** Every request received, in order. */
  readonly requests: ReplayRequest[];
}

/** A fetch that returns the given responses in order and fails the test on an unexpected extra request. */
export function createReplayFetch(responses: RecordedResponse[]): ReplayFetch {
  const requests: ReplayRequest[] = [];
  const replay = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted", "AbortError");
    }
    requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    const recorded = responses[requests.length - 1];
    if (!recorded) {
      throw new Error(`Replay fetch: no recorded response for request ${requests.length} (${url})`);
    }
    const ok = recorded.status >= 200 && recorded.status < 300;
    return new Response(recorded.body, {
      status: recorded.status,
      headers: { "content-type": ok ? "text/event-stream" : "application/json", ...recorded.headers },
    });
  };
  return Object.assign(replay, { requests });
}

/** Build a server-sent-events body from `[event, data]` pairs (Anthropic style) or bare data (OpenAI style). */
export function sseBody(events: (readonly [event: string | null, data: unknown])[]): string {
  return events
    .map(([event, data]) => {
      const payload = typeof data === "string" ? data : JSON.stringify(data);
      return `${event ? `event: ${event}\n` : ""}data: ${payload}\n\n`;
    })
    .join("");
}
