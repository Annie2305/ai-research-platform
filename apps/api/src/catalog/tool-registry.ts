import type { PlatformTool } from "@arp/agent-runtime";
import { Files } from "../files/files.ts";
import type pg from "pg";
import { builtinTool, type BuiltinToolOptions } from "./builtin-tools.ts";
import { RunConfigError } from "../agent-config/agent-config.ts";
import { presetBase, presetDefinition, presetInputValidator, type PresetRow } from "../library/presets.ts";
import { authorize, type WorkbenchAction } from "../workbench/authorization.ts";
import { Simulations } from "../simulation/simulations.ts";

interface Context { userId: string; workbenchId: string; runId?: string; verifiedVersions?: Set<string> }
type Db = pg.Pool;
type ToolRow = PresetRow & { tool_id: string; version: string; kind: string; name: string; description: string; required_permission: WorkbenchAction; status: string; owner_workbench_id: string | null };

// Dispatchers are platform code; Library data cannot register a handler. Script arrives with the Phase 5 sandbox.
const HANDLERS = Object.freeze({
  builtin: async (db: Db, row: ToolRow, context: Context, options: BuiltinToolOptions): Promise<PlatformTool> => {
    const tool = builtinTool(row.tool_id, row.version, { ...options, fileContext: { files: new Files(db), ...context }, simulationContext: { simulations: new Simulations(db), pool: db, ...context } });
    if (!tool) throw new RunConfigError(`tool ${row.tool_id} ${row.version} has no builtin handler`);
    return { ...tool, toolId: row.tool_id, execute: async (args, ctx) => {
      await authorize(db, context.userId, context.workbenchId, row.required_permission);
      return tool.execute(args, ctx);
    } };
  },
  preset: async (db: Db, row: ToolRow, context: Context, options: BuiltinToolOptions): Promise<PlatformTool> => {
    const base = await presetBase(db, presetDefinition(row));
    const tool = await HANDLERS.builtin(db, base, context, options);
    const validate = presetInputValidator(row.input_schema);
    const validateMerged = presetInputValidator(base.input_schema);
    const merge = (args: Record<string, unknown>) => ({ ...args, ...structuredClone(row.fixed_arguments) });
    return {
      ...tool, toolId: row.tool_id, name: row.name, label: row.name, description: row.description,
      version: row.version, parameters: row.input_schema, executionInput: merge,
      execute: async (args, ctx) => {
        if (!validate(args)) return { text: "Invalid preset arguments", isError: true, details: { code: "validation_failed" } };
        const merged = merge(args);
        if (!validateMerged(merged)) return { text: "Invalid merged arguments", isError: true };
        return tool.execute(merged, ctx);
      },
    };
  },
});

/** Exported for the closed-handler regression test. */
export const TOOL_DISPATCHERS = Object.freeze(Object.keys(HANDLERS));

export async function resolveTool(db: Db, ref: { tool_id: string; version: string }, context: Context, options: BuiltinToolOptions = {}): Promise<PlatformTool> {
  const row = (await db.query<ToolRow>("SELECT * FROM tool_definitions WHERE tool_id=$1 AND version=$2", [ref.tool_id, ref.version])).rows[0];
  if (!row || row.status !== "approved" || (row.owner_workbench_id !== null && row.owner_workbench_id !== context.workbenchId)) throw new RunConfigError("Tool version is not available");
  if (!Object.hasOwn(HANDLERS, row.kind)) throw new RunConfigError(`Unsupported tool handler ${row.kind}`);
  return HANDLERS[row.kind as keyof typeof HANDLERS](db, row, context, options);
}
