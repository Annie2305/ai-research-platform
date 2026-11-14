import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";

/** Deterministic PRNG (mulberry32), so jittered timings and generated data repeat per seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Record every event an agent emits, in order. */
export function recordEvents(agent: Agent): AgentEvent[] {
  const events: AgentEvent[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  return events;
}

const VOLATILE_KEYS = new Set(["timestamp", "durationMs"]);

/** Deep copy without wall-clock fields, so transcripts from different runs can be compared. */
export function withoutTimings<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutTimings) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) if (!VOLATILE_KEYS.has(key)) out[key] = withoutTimings(v);
    return out as T;
  }
  return value;
}

/** The JSON round trip a JSONB column performs at the JavaScript boundary. */
export function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Paths of properties whose value is `undefined` (JSON drops these keys). */
export function undefinedPaths(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => undefinedPaths(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => (v === undefined ? [`${path}.${k}`] : undefinedPaths(v, `${path}.${k}`)));
  }
  return [];
}

export function lastMessage(messages: AgentMessage[]): AgentMessage {
  const message = messages[messages.length - 1];
  if (!message) throw new Error("transcript is empty");
  return message;
}

export function textOf(message: AgentMessage): string {
  if (!("content" in message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  return content.map((c) => ("text" in c ? c.text : "")).join("");
}
