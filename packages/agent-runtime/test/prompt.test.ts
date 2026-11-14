import { describe, expect, it } from "vitest";
import { promptContentSha256, renderSystemPrompt, type RenderablePrompt } from "../src/prompt.ts";

describe("Library prompt rendering (AR-5.4)", () => {
  const system: RenderablePrompt = { promptId: 'style"', version: "1.0.0", kind: "system", body: "Keep evidence separate from hypotheses.", variables: [] };
  it("renders base, skills, system prompts and workbench instructions in order, excluding message templates", () => {
    const message: RenderablePrompt = { promptId: "request", version: "1.0.0", kind: "message", body: "MESSAGE_TEMPLATE_MUST_NOT_RENDER", variables: [] };
    const text = renderSystemPrompt({ basePrompt: "BASE", skills: [{ skillId: "method", version: "1.0.0", body: "SKILL", resources: { "rules.md": "RULE" } }], prompts: [message, system], workbenchPrompt: "WORKBENCH" });
    expect(text.indexOf("BASE")).toBe(0);
    expect(text.indexOf("SKILL")).toBeGreaterThan(text.indexOf("BASE"));
    expect(text.indexOf("RULE")).toBeGreaterThan(text.indexOf("SKILL"));
    expect(text.indexOf(system.body)).toBeGreaterThan(text.indexOf("RULE"));
    expect(text.indexOf("WORKBENCH")).toBeGreaterThan(text.indexOf(system.body));
    expect(text).toContain('name="style&quot;"');
    expect(text).not.toContain(message.body);
  });

  it("preserves schema-1 rendering when no Library prompts are supplied", () => {
    expect(renderSystemPrompt({ basePrompt: "BASE", skills: [], workbenchPrompt: "WORKBENCH" }))
      .toBe("BASE\n\n<workbench_instructions>\nWORKBENCH\n</workbench_instructions>");
  });

  it("hashes the immutable prompt kind, version, body and ordered variable declaration", () => {
    const hash = promptContentSha256(system);
    for (const patch of [{ kind: "message" as const }, { version: "2.0.0" }, { body: "different" }, { variables: ["question"] }]) {
      expect(promptContentSha256({ ...system, ...patch })).not.toBe(hash);
    }
    expect(promptContentSha256({ ...system })).toBe(hash);
  });
});
