/**
 * System prompt assembly (AR-5.4, ADR-021, pi-integration §7).
 *
 * Order: platform base prompt, enabled skills, enabled Library system prompts, then workbench instructions.
 * Rendering is byte-deterministic for a given snapshot, so an unchanged configuration keeps provider prompt caches.
 */
import { createHash } from "node:crypto";

/** D-07 (decided 2026-11-14): at most 32 KiB per rendered skill and 96 KiB for all rendered skills together. */
export const SKILL_MAX_RENDERED_BYTES = 32 * 1024;
export const SKILLS_MAX_TOTAL_RENDERED_BYTES = 96 * 1024;

export interface RenderableSkill {
  skillId: string;
  version: string;
  body: string;
  /** Text resources by relative path. Binary resources are out of scope (ADR-021). */
  resources: Record<string, string>;
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** One skill as it appears in the system prompt. Resources follow the body, sorted by path. */
export function renderSkill(skill: RenderableSkill): string {
  const parts = [`<skill name="${escapeAttr(skill.skillId)}" version="${escapeAttr(skill.version)}">`, skill.body.trim()];
  for (const path of Object.keys(skill.resources).sort()) {
    parts.push(`<resource path="${escapeAttr(path)}">`, skill.resources[path]!.trim(), "</resource>");
  }
  parts.push("</skill>");
  return parts.join("\n");
}

export const renderedBytes = (text: string) => Buffer.byteLength(text, "utf8");

/** sha256 over the skill's canonical content, recorded in snapshots (AR-5.2). */
export function skillContentSha256(skill: RenderableSkill): string {
  return createHash("sha256").update(renderSkill(skill), "utf8").digest("hex");
}

export const PLATFORM_BASE_PROMPT =
  "You are the AI Research Platform agent working inside one research workbench. Use only the tools you are given, " +
  "say when a tool fails or a result is uncertain, and never invent data, files or results.";

export interface RenderablePrompt {
  promptId: string;
  version: string;
  kind: "system" | "message";
  body: string;
  variables: string[];
}

/** Hash all immutable prompt content, including its ordered variable declaration. */
export function promptContentSha256(prompt: RenderablePrompt): string {
  return createHash("sha256").update(JSON.stringify([prompt.promptId, prompt.version, prompt.kind, prompt.body, prompt.variables]), "utf8").digest("hex");
}

export interface SystemPromptParts {
  basePrompt: string;
  /** In snapshot order. */
  skills: RenderableSkill[];
  prompts?: RenderablePrompt[];
  workbenchPrompt?: string;
}

export function renderSystemPrompt(parts: SystemPromptParts): string {
  const sections = [parts.basePrompt.trim()];
  if (parts.skills.length > 0) sections.push(["<skills>", ...parts.skills.map(renderSkill), "</skills>"].join("\n"));
  const systemPrompts = (parts.prompts ?? []).filter((prompt) => prompt.kind === "system");
  if (systemPrompts.length > 0) {
    sections.push(["<prompts>", ...systemPrompts.map((prompt) =>
      `<prompt name="${escapeAttr(prompt.promptId)}" version="${escapeAttr(prompt.version)}">\n${prompt.body.trim()}\n</prompt>`), "</prompts>"].join("\n"));
  }
  const workbench = parts.workbenchPrompt?.trim();
  if (workbench) sections.push(`<workbench_instructions>\n${workbench}\n</workbench_instructions>`);
  return sections.join("\n\n");
}
