import type { PlatformComponents } from "@arp/shared-types";

export type Schemas = PlatformComponents["schemas"];
export type LibraryItem = Schemas["LibraryItemVersion"];
export type SnapshotInput = Schemas["AgentConfigSnapshotInput"];
/** The contract leaves persisted snapshots open for schema evolution. These are the fields the UI reads. */
export type LibraryConfig = Omit<Schemas["AgentConfigVersion"], "snapshot"> & {
  snapshot?: Omit<SnapshotInput, "bundles"> & { bundles?: (Schemas["BundleReference"] & { customised?: boolean })[] };
};

/** Copy only writable references; hashes and computed bundle provenance belong to the server. */
export function snapshotInput(snapshot: SnapshotInput): SnapshotInput {
  return {
    model: { catalog_entry_id: snapshot.model.catalog_entry_id }, parameters: { ...snapshot.parameters },
    tools: snapshot.tools.map(({ tool_id, version }) => ({ tool_id, version })),
    skills: snapshot.skills.map(({ skill_id, version }) => ({ skill_id, version })),
    prompts: snapshot.prompts?.map(({ prompt_id, version }) => ({ prompt_id, version })),
    bundles: snapshot.bundles?.map(({ bundle_id, version }) => ({ bundle_id, version })), limits: snapshot.limits,
  };
}

export function itemEnabled(input: SnapshotInput, item: LibraryItem): boolean {
  const refs = item.kind === "skill" ? input.skills.map(x => [x.skill_id, x.version])
    : item.kind === "tool" ? input.tools.map(x => [x.tool_id, x.version])
    : item.kind === "prompt" ? input.prompts?.map(x => [x.prompt_id, x.version])
    : input.bundles?.map(x => [x.bundle_id, x.version]);
  return !!refs?.some(([id, version]) => id === item.item_id && version === item.version);
}

export function toggleItem(input: SnapshotInput, item: LibraryItem, enabled: boolean): SnapshotInput {
  const version = item.version;
  if (item.kind === "skill") return { ...input, skills: [...input.skills.filter(x => x.skill_id !== item.item_id), ...(enabled ? [{ skill_id: item.item_id, version }] : [])] };
  if (item.kind === "tool") return { ...input, tools: [...input.tools.filter(x => x.tool_id !== item.item_id), ...(enabled ? [{ tool_id: item.item_id, version }] : [])] };
  if (item.kind === "prompt") return { ...input, prompts: [...(input.prompts ?? []).filter(x => x.prompt_id !== item.item_id), ...(enabled ? [{ prompt_id: item.item_id, version }] : [])] };
  return input;
}

export function libraryError(error: unknown): string {
  if (error instanceof Error && "error" in error) {
    const problem = error.error as { code: string; message: string; details?: { problems?: string[] } };
    return `${problem.code}: ${problem.message}${problem.details?.problems?.length ? ` — ${problem.details.problems.join("; ")}` : ""}`;
  }
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

export function itemInput(item: LibraryItem): Schemas["LibraryItemInput"] | null {
  const common = { name: item.name, description: item.description, version: item.version };
  if (item.kind === "skill") return { ...common, kind: "skill", body_md: item.body_md, text_resources: item.text_resources, allowed_tools: item.allowed_tools };
  if (item.kind === "prompt") return { ...common, kind: "prompt", prompt_kind: item.prompt_kind, body: item.body, variables: item.variables };
  if (item.kind === "tool" && item.tool_kind === "preset" && item.base_tool) return { ...common, kind: "tool", tool_kind: "preset", base_tool: item.base_tool, fixed_arguments: item.fixed_arguments ?? {}, input_schema: item.input_schema };
  if (item.kind === "tool" && item.tool_kind === "script" && typeof item.code_text === "string") return { ...common, kind: "tool", tool_kind: "script", code_text: item.code_text, input_schema: item.input_schema, ...(item.timeout_s !== undefined ? { timeout_s: item.timeout_s } : {}) };
  return null;
}
