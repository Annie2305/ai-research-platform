const ref = (id: string) => ({ type: "object", required: [id, "version"], additionalProperties: false, properties: { [id]: { type: "string" }, version: { type: "string" } } });
export const bundleRefSchema = ref("bundle_id");
export const snapshotInputSchema = {
  type: "object",
  required: ["model", "parameters", "tools", "skills"],
  additionalProperties: false,
  properties: {
    model: { type: "object", required: ["catalog_entry_id"], additionalProperties: false, properties: { catalog_entry_id: { type: "string" } } },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        thinking_level: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
        max_output_tokens: { type: "integer", minimum: 1 },
        workbench_prompt: { type: "string" },
      },
    },
    tools: { type: "array", items: ref("tool_id") },
    skills: { type: "array", items: ref("skill_id") },
    prompts: { type: "array", items: ref("prompt_id") },
    bundles: { type: "array", items: bundleRefSchema },
    limits: {
      type: "object",
      additionalProperties: false,
      properties: { python: { type: "object", additionalProperties: false, properties: { job_timeout_s: { type: "integer", minimum: 1 } } } },
    },
  },
} as const;
