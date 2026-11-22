import { Ajv } from "ajv";
import type pg from "pg";
import { configInvalid } from "../catalog/catalog.ts";
import { loadCapabilities, parameterProblems } from "../simulation/simulations.ts";

export interface PresetDefinition {
  base_tool: { tool_id: string; version: string };
  fixed_arguments: Record<string, unknown>;
  input_schema: Record<string, unknown>;
}

export interface PresetRow {
  base_tool_id: string;
  base_tool_version: string;
  fixed_arguments: Record<string, unknown>;
  input_schema: Record<string, unknown>;
}
export const presetDefinition = (row: PresetRow): PresetDefinition => ({
  base_tool: { tool_id: row.base_tool_id, version: row.base_tool_version },
  fixed_arguments: row.fixed_arguments, input_schema: row.input_schema,
});

// Validation never coerces, removes unknown properties, or inserts defaults.
const ajv = new Ajv({ strict: true, allErrors: false, validateFormats: false });
type Schema = Record<string, any>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const annotations = new Set(["description", "title"]);
const lower = new Set(["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"]);
const upper = new Set(["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"]);
// `format` must equal the base's both ways (run_simulation's input version IDs are `format: uuid`): formats aren't
// validated (`validateFormats: false`), so a preset may neither drop nor introduce or change one.
const supported = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "pattern", "format", "uniqueItems", ...annotations, ...lower, ...upper]);

/** Conservative subset proof for the builtin object/scalar/array schema vocabulary. Fail closed on other forms. */
function subset(base: Schema, narrow: Schema): boolean {
  if (!base || !narrow || typeof base !== "object" || typeof narrow !== "object" || Array.isArray(narrow)) return false;
  if ([...Object.keys(base), ...Object.keys(narrow)].some((key) => !supported.has(key))) return false;
  if (base.type !== narrow.type || typeof base.type !== "string") return false;
  if (!same(base.format, narrow.format)) return false;
  for (const key of Object.keys(base)) {
    if (annotations.has(key) || ["type", "properties", "required", "items", "enum", "const"].includes(key)) continue;
    if (lower.has(key)) { if (!(narrow[key] >= base[key])) return false; }
    else if (upper.has(key)) { if (!(narrow[key] <= base[key])) return false; }
    else if (!same(base[key], narrow[key])) return false;
  }
  if (base.enum && (!Array.isArray(narrow.enum) || narrow.enum.some((v: unknown) => !base.enum.some((b: unknown) => same(v, b))))) return false;
  if ("const" in base && !same(base.const, narrow.const)) return false;
  if (base.type === "object") {
    if (base.additionalProperties !== false || narrow.additionalProperties !== false) return false;
    const props = narrow.properties ?? {};
    if (Object.keys(props).some((key) => !Object.hasOwn(base.properties ?? {}, key) || !subset(base.properties[key], props[key]))) return false;
    if ((base.required ?? []).some((key: string) => !(narrow.required ?? []).includes(key))) return false;
    if ((narrow.required ?? []).some((key: string) => !Object.hasOwn(props, key))) return false;
  }
  if (base.type === "array" && !subset(base.items, narrow.items)) return false;
  return true;
}

export function validatePreset(baseSchema: Schema, definition: PresetDefinition): void {
  try {
    const fixed = definition.fixed_arguments;
    if (!fixed || typeof fixed !== "object" || Array.isArray(fixed)) throw new Error();
    const remaining = structuredClone(baseSchema);
    if (remaining.type !== "object" || remaining.additionalProperties !== false) throw new Error();
    for (const [key, value] of Object.entries(fixed)) {
      if (!Object.hasOwn(remaining.properties ?? {}, key) || !ajv.compile(remaining.properties[key])(value)) throw new Error();
      delete remaining.properties[key];
    }
    const fixedCount = Object.keys(fixed).length;
    if (remaining.minProperties !== undefined) remaining.minProperties = Math.max(0, remaining.minProperties - fixedCount);
    if (remaining.maxProperties !== undefined) {
      remaining.maxProperties -= fixedCount;
      if (remaining.maxProperties < 0) throw new Error();
    }
    remaining.required = (remaining.required ?? []).filter((key: string) => !Object.hasOwn(fixed, key));
    ajv.compile(definition.input_schema);
    if (!subset(remaining, definition.input_schema)) throw new Error();
  } catch {
    throw configInvalid("Invalid preset", ["input_schema must narrow the builtin schema, exclude fixed arguments, reject unknown properties, and retain all unfixed required arguments; fixed values must satisfy the base schema"]);
  }
}

export async function presetBase(db: Pick<pg.Pool, "query">, definition: PresetDefinition) {
  const base = (await db.query("SELECT * FROM tool_definitions WHERE tool_id=$1 AND version=$2", [definition.base_tool.tool_id, definition.base_tool.version])).rows[0];
  if (!base || base.kind !== "builtin" || base.status !== "approved" || base.owner_workbench_id !== null) {
    throw configInvalid("Invalid preset", ["base_tool must reference an approved platform builtin version; presets cannot chain"]);
  }
  validatePreset(base.input_schema, definition);
  return base;
}

export function presetInputValidator(schema: Record<string, unknown>) {
  return ajv.compile(schema);
}

/** The builtin whose `parameters` argument the simulator validates (agent-tools.md › run_simulation). */
const SIMULATION_SUBMIT_TOOL = "run_simulation";

/**
 * Registration check for a preset over the simulation submit tool (ticket 34): fixed `parameters` must satisfy the
 * simulator's parameter schema, as the job-worker last read it from `GET /v1/capabilities` (`simulator_capabilities`).
 * Without a reported schema the preset can't be checked, so it is refused rather than registered unchecked.
 * Submission validates the merged parameters again, against the capabilities current then.
 */
export async function checkPresetSimulatorParameters(db: Pick<pg.Pool, "query">, definition: PresetDefinition): Promise<void> {
  if (definition.base_tool.tool_id !== SIMULATION_SUBMIT_TOOL || !Object.hasOwn(definition.fixed_arguments, "parameters")) return;
  const capabilities = await loadCapabilities(db);
  if (!capabilities) throw configInvalid("Invalid preset", ["fixed_arguments.parameters: the simulator hasn't reported its parameter schema yet; try again once the job-worker has reached it"]);
  const problems = parameterProblems(capabilities.parameters_schema as Record<string, unknown>, definition.fixed_arguments.parameters);
  if (problems.length) throw configInvalid("Invalid preset", problems.map((p) => `fixed_arguments.parameters ${p} (the simulator's parameter schema)`));
}
