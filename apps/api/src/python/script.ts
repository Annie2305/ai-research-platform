import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import type { PlatformTool } from "@arp/agent-runtime";
import { configInvalid } from "../catalog/catalog.ts";
import { ApiProblem, validationFailed } from "../errors.ts";
import { PYTHON_ARGS_MAX_BYTES, PYTHON_CODE_MAX_BYTES, PYTHON_MAX_INPUTS, type PythonConfig } from "./config.ts";
import { validMountName } from "./executions.ts";
import { pythonToolError, runPythonExecution, type PythonToolContext } from "./tool.ts";

/**
 * Script tools (ADR-023, AR-4.7, agent-tools.md › script tools; ticket 36): a Library tool version made of Python code
 * and an input schema. A call runs the **definition's** code as a `python_execution` job through exactly the
 * `run_python` path (`runPythonExecution`): the model supplies only arguments, which are validated against the schema
 * and staged as `/input/.platform/args.json`; every property marked `"x-platform-file": true` takes a file version ID,
 * authorised for read from the run's workbench and staged as `/input/<property name>`. Nothing from the arguments is
 * ever sent as the code: the executed `main.py` is always the version's `code_text`, and the arguments reach only
 * `args.json` (a script that itself treats an argument as code is its author's choice, and enabling it grants that).
 * The code never runs in a platform process (I-4).
 */

/** The schema keyword marking a file parameter: its value is a file version ID, staged as an input. */
export const FILE_PARAMETER = "x-platform-file";
/** Script code, like `run_python` code: UTF-8, at most 64 KiB (agent-tools.md). */
export const SCRIPT_CODE_MAX_BYTES = PYTHON_CODE_MAX_BYTES;

// JSON Schema 2020-12 (Ajv's 2020 class). Validation never coerces, removes unknown properties or inserts defaults,
// only an object's own properties count (`ownProperties`), and unknown keywords are refused (strict), except the file
// marker. Every compile uses a fresh, short-lived Ajv instance (review round 1): compiled schemas never accumulate in a
// process-wide compiler, and one author's `$id` can't collide with another's.
const newAjv = () => new Ajv2020({ strict: true, allErrors: false, validateFormats: false, ownProperties: true, keywords: [FILE_PARAMETER] });
let compilations = 0;
/** How many author schemas this process has compiled (tests: a refused request compiles nothing). */
export const scriptSchemaCompilations = () => compilations;
function compileSchema(schema: Schema): { validate: ValidateFunction; errorsText: (errors: ValidateFunction["errors"]) => string } {
  compilations++;
  const ajv = newAjv();
  return { validate: ajv.compile(compilable(schema)), errorsText: (errors) => ajv.errorsText(errors) };
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
type Schema = Record<string, unknown>;

/** Keywords whose value is a subschema, a map of subschemas, or a list of subschemas (2020-12, and older forms). */
const SCHEMA_ONE = ["additionalProperties", "unevaluatedProperties", "additionalItems", "unevaluatedItems", "contains", "propertyNames", "not", "if", "then", "else", "contentSchema"];
/**
 * Refused anywhere in schema positions (review rounds 1 to 3): regular expressions (backtracking), `contains` (keeps
 * argument validation linear in the arguments' size), asynchronous
 * validation, and references, so every subschema that is evaluated is one `walk` has checked (a `$ref` could reach a
 * position the walk doesn't treat as a schema).
 */
const REFUSED = ["pattern", "patternProperties", "contains", "minContains", "maxContains", "$async", "$ref", "$dynamicRef", "$recursiveRef", "$anchor", "$dynamicAnchor", "$recursiveAnchor", "$defs", "definitions"];
const SCHEMA_MAP = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];
const SCHEMA_LIST = ["allOf", "anyOf", "oneOf", "prefixItems"];
const pointer = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");

/**
 * Visits every subschema in schema positions only (never inside `default`, `examples`, `const` or `enum` values, and
 * never treating a property name as a keyword), with its JSON pointer.
 */
function walk(node: unknown, path: string, visit: (schema: Schema, path: string) => void) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const schema = node as Schema;
  visit(schema, path);
  for (const key of SCHEMA_ONE) if (Object.hasOwn(schema, key)) walk(schema[key], `${path}/${key}`, visit);
  for (const key of SCHEMA_MAP) {
    const map = schema[key];
    if (map && typeof map === "object" && !Array.isArray(map)) for (const [name, sub] of Object.entries(map)) walk(sub, `${path}/${key}/${pointer(name)}`, visit);
  }
  for (const key of SCHEMA_LIST) if (Array.isArray(schema[key])) (schema[key] as unknown[]).forEach((sub, i) => walk(sub, `${path}/${key}/${i}`, visit));
  if (Array.isArray(schema.items)) schema.items.forEach((sub, i) => walk(sub, `${path}/items/${i}`, visit));
  else if (Object.hasOwn(schema, "items")) walk(schema.items, `${path}/items`, visit);
}

/** A copy without `$id` and `$schema` in schema positions: they are never resolved remotely or registered by ID. */
function compilable(schema: Schema): Schema {
  const out = structuredClone(schema);
  walk(out, "", (sub) => { delete sub.$id; delete sub.$schema; });
  return out;
}

export interface ScriptDefinition { code_text: string; input_schema: Schema; timeout_s?: number | undefined }
export interface ScriptRow { tool_id: string; version: string; name: string; description: string; input_schema: Schema; code_text: string; code_sha256: string; script_timeout_s: number | null }

export const sha256Text = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

/** The file parameters of a (validated) script input schema, in property order. */
export function fileParameters(schema: Schema): string[] {
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  return Object.keys(properties).filter((name) => properties[name]?.[FILE_PARAMETER] === true);
}

/**
 * Authoring validation of a script definition (Library create, version, fork and the built-in bundle seed). The input
 * schema must be a closed object (`additionalProperties: false`) that compiles; a file parameter is a top-level string
 * property whose name is a valid mount name (never `.platform`, which holds the platform's own files), at most
 * `PYTHON_MAX_INPUTS` of them. Throws `validation_failed` (malformed code or timeout) or `config_invalid` (the schema).
 */
export function validateScriptDefinition(definition: ScriptDefinition, config: Pick<PythonConfig, "maxTimeoutS">): void {
  const code = definition.code_text;
  if (typeof code !== "string" || !code.trim() || code.includes("\u0000") || LONE_SURROGATE.test(code)) throw validationFailed("code_text must be non-empty UTF-8 text without NUL characters", { field: "code_text" });
  if (Buffer.byteLength(code, "utf8") > SCRIPT_CODE_MAX_BYTES) throw new ApiProblem(422, "config_invalid", `code_text is larger than ${SCRIPT_CODE_MAX_BYTES} bytes`, { field: "code_text", used_bytes: Buffer.byteLength(code, "utf8"), max_bytes: SCRIPT_CODE_MAX_BYTES });
  const t = definition.timeout_s;
  if (t !== undefined && (!Number.isSafeInteger(t) || t < 1 || t > config.maxTimeoutS)) throw validationFailed(`timeout_s must be an integer from 1 to ${config.maxTimeoutS}`, { field: "timeout_s" });
  const problems = scriptSchemaProblems(definition.input_schema);
  if (problems.length) throw configInvalid("Invalid script tool", problems);
}

export function scriptSchemaProblems(schema: unknown): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return ["input_schema must be a JSON object"];
  const s = schema as Schema;
  const problems: string[] = [];
  if (s.type !== "object" || s.additionalProperties !== false) problems.push("input_schema must be a closed object: type \"object\" with additionalProperties false");
  // Structure first, without compiling anything: regular expressions (backtracking) and the marker's placement.
  const properties = (s.properties && typeof s.properties === "object" && !Array.isArray(s.properties) ? s.properties : {}) as Record<string, Schema>;
  walk(s, "", (sub, at) => {
    for (const keyword of REFUSED) if (Object.hasOwn(sub, keyword)) problems.push(`${keyword} isn't allowed in a script tool's input schema (found at ${at || "/"}): ${keyword.includes("attern") ? "regular expressions in author schemas aren't evaluated" : keyword.toLowerCase().includes("contains") ? "argument validation stays linear in the arguments' size" : keyword === "$async" ? "validation is synchronous" : "references and definitions aren't supported; write the subschema in place"}`);
    if (Object.hasOwn(sub, FILE_PARAMETER) && !Object.keys(properties).some((name) => at === `/properties/${pointer(name)}`)) problems.push(`${FILE_PARAMETER} is allowed only on a top-level property (found at ${at || "/"})`);
  });
  const files = Object.keys(properties).filter((name) => properties[name] && typeof properties[name] === "object" && Object.hasOwn(properties[name]!, FILE_PARAMETER));
  for (const name of files) {
    const p = properties[name]!;
    if (p[FILE_PARAMETER] !== true) problems.push(`properties.${name}: ${FILE_PARAMETER} must be true`);
    if (p.type !== "string") problems.push(`properties.${name}: a file parameter is a string (a file version ID)`);
    if (!validMountName(name)) problems.push(`properties.${name}: a file parameter's name is its mount name under /input; it must match [A-Za-z0-9._-]{1,128} and not be ., .. or .platform`);
  }
  if (files.length > PYTHON_MAX_INPUTS) problems.push(`at most ${PYTHON_MAX_INPUTS} file parameters`);
  if (problems.length) return problems;
  try { compileSchema(s); } catch (e) { problems.push(`input_schema is not a valid JSON Schema: ${(e as Error).message}`); }
  return problems;
}

/**
 * The schema the model sees (and D-09 counts): the file marker becomes a description note and `$id`/`$schema` are left
 * out (some providers refuse unknown keywords).
 */
export function modelSchema(schema: Schema): Schema {
  const out = compilable(schema);
  const properties = (out.properties ?? {}) as Record<string, Schema>;
  for (const name of fileParameters(schema)) {
    const { [FILE_PARAMETER]: _marker, ...rest } = properties[name]!;
    const note = "A file version ID (version_id from list_files or read_file); the file is mounted read-only at /input/" + name + ".";
    properties[name] = { ...rest, description: typeof rest.description === "string" && rest.description ? `${rest.description} ${note}` : note };
  }
  return out;
}

// Compiled call validators, bounded (versions are immutable, so recompiling is only work). Each owns its Ajv instance.
const validators = new Map<string, ReturnType<typeof compileSchema>>();
function validatorFor(row: ScriptRow): ReturnType<typeof compileSchema> {
  const key = `${row.tool_id}@${row.version}`;
  let v = validators.get(key);
  if (!v) {
    if (validators.size >= 200) validators.clear();
    v = compileSchema(row.input_schema);
    validators.set(key, v);
  }
  return v;
}

/**
 * The script dispatcher's tool for one definition version. The access check (`checkCall`: `agent.run` plus the
 * definition's `file.write`) runs before this, in the registry.
 */
export function scriptTool(row: ScriptRow, context: PythonToolContext): PlatformTool {
  const files = fileParameters(row.input_schema);
  return {
    name: row.name, label: row.name, version: row.version, replay: "never", description: row.description, parameters: modelSchema(row.input_schema),
    // The arguments are validated here, after the registry's access check, never by the agent loop first: a malformed
    // call is still authorised and audited, and nothing is coerced, so what is recorded is what is staged.
    validatesArguments: true,
    execute: async (args, invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        // The 64 KiB arguments limit before any schema work.
        const size = Buffer.byteLength(JSON.stringify(args ?? null), "utf8");
        if (size > PYTHON_ARGS_MAX_BYTES) throw new ApiProblem(413, "payload_too_large", `The arguments are larger than ${PYTHON_ARGS_MAX_BYTES} bytes`, { field: "arguments" });
        const { validate, errorsText } = validatorFor(row);
        // `$async` is refused at registration; a stored async schema is refused before its validator is ever called (no
        // promise is created), and a non-boolean result is refused too.
        if ((validate as { $async?: unknown }).$async || row.input_schema.$async) throw new Error(`script ${row.tool_id} ${row.version}: its validator isn't synchronous`);
        const valid: unknown = validate(args);
        if (typeof valid !== "boolean") throw new Error(`script ${row.tool_id} ${row.version}: its validator isn't synchronous`);
        if (!valid) throw new ApiProblem(422, "validation_failed", `Invalid ${row.name} arguments: ${errorsText(validate.errors)}`);
        // The code is the definition's, exactly as registered (I-1: nothing the model sends is code).
        if (sha256Text(row.code_text) !== row.code_sha256) throw new Error(`script ${row.tool_id} ${row.version}: code_text doesn't match code_sha256`);
        // Own properties only: an omitted parameter named like an inherited one (`toString`) is not an input.
        const inputs = files.filter((name) => Object.hasOwn(args, name)).map((name) => ({ version_id: args[name] as string, as: name }));
        return await runPythonExecution(context, {
          code: row.code_text, inputs, args: structuredClone(args),
          ...(row.script_timeout_s !== null ? { timeoutS: row.script_timeout_s } : {}),
          toolId: row.tool_id, toolVersion: row.version,
        }, invocation);
      } catch (error) {
        return pythonToolError(error, invocation);
      }
    },
  };
}
