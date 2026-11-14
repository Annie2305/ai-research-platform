/**
 * Agent construction defaults (pi-integration §4) and the required provider attribution (§4.1).
 */
import { describe, expect, it } from "vitest";
import { PI_ATTRIBUTION } from "@earendil-works/pi-ai";
import { AgentRuntimeConfigError, createRunAgent, parseProviderAttribution, type ProviderAttribution } from "../src/index.ts";
import { createScriptedStreamFn, scriptedModel } from "../src/testing/index.ts";

describe("AGENT_PROVIDER_ATTRIBUTION", () => {
  it.each([undefined, "", "  ", "pi", "None"])("rejects %j (no implicit default)", (raw) => {
    expect(() => parseProviderAttribution(raw)).toThrow(AgentRuntimeConfigError);
  });

  it.each(["none", "pi-default", " none "])("accepts %j", (raw) => {
    expect(parseProviderAttribution(raw)).toBe(raw.trim());
  });
});

describe("createRunAgent", () => {
  async function firstRequestOptions(attribution: ProviderAttribution) {
    const stream = createScriptedStreamFn([{ content: [{ type: "text", text: "hi" }] }]);
    const agent = createRunAgent({
      model: scriptedModel(),
      systemPrompt: "p",
      tools: [],
      streamFn: stream,
      attribution,
      sessionId: "session-42",
      getApiKey: (provider) => `key-for-${provider}`,
    });
    expect(agent.toolExecution).toBe("sequential");
    await agent.prompt("hello");
    return stream.requests[0]!.options!;
  }

  it("sends no attribution for `none`, overriding Pi's default", async () => {
    const options = await firstRequestOptions("none");
    expect(options.identity?.attribution).toBeNull();
    expect(options.sessionId).toBe("session-42");
    expect(options.apiKey).toBe("key-for-scripted");
  });

  it("keeps Pi's attribution for `pi-default`", async () => {
    const options = await firstRequestOptions("pi-default");
    expect(options.identity?.attribution).toEqual(PI_ATTRIBUTION);
  });
});
