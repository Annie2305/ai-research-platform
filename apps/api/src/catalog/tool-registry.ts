import type { PlatformTool } from "@arp/agent-runtime";
import { Files } from "../files/files.ts";
import type pg from "pg";
import { builtinTool, type BuiltinToolOptions } from "./builtin-tools.ts";
import { RunConfigError } from "../agent-config/agent-config.ts";
import { presetBase, presetDefinition, presetInputValidator, type PresetRow } from "../library/presets.ts";
import { authorize, type WorkbenchAction } from "../workbench/authorization.ts";
import { Simulations } from "../simulation/simulations.ts";
import { PythonExecutions } from "../python/executions.ts";
import { loadPythonConfig, type PythonConfig } from "../python/config.ts";
import type { Redis } from "ioredis";
import { WorkbenchEvents } from "../events/workbench-events.ts";
import { recordAudit, type AuditOutcome } from "../audit/audit.ts";
import { isDenial } from "../errors.ts";
import { scriptTool, type ScriptRow } from "../python/script.ts";

interface Context { userId: string; workbenchId: string; runId?: string; verifiedVersions?: Set<string> }
/** What `run_python` needs beyond the run's identity (ticket 27): its configuration, the snapshot's timeout, Redis. */
export interface PythonOptions { config?: PythonConfig; snapshotTimeoutS?: number; redis?: Redis; pollMs?: number }
type Db = pg.Pool;
type ToolRow = PresetRow & ScriptRow & { tool_id: string; version: string; kind: string; name: string; description: string; required_permission: WorkbenchAction; status: string; owner_workbench_id: string | null };

/**
 * Tools whose calls are audited whatever their outcome (AR-13.4, AR-4.1 audit metadata). Every other tool records an
 * event only when authorisation refuses a call.
 */
export const AUDITED_TOOLS: Readonly<Record<string, string>> = Object.freeze({ run_simulation: "simulation.submit", run_python: "python.execute" });
/** Every script tool call runs Python, so it is audited as `run_python` is (its success inside `PythonExecutions.create`). */
const SCRIPT_AUDIT_ACTION = "python.execute";
const auditActionOf = (row: Pick<ToolRow, "tool_id" | "kind">) => row.kind === "script" ? SCRIPT_AUDIT_ACTION : AUDITED_TOOLS[row.tool_id];

/** Never fails the call: a tool whose effect committed must not report an error because its audit insert failed. */
async function auditToolCall(db: Db, context: Context, toolId: string, toolCallId: string, outcome: AuditOutcome, action: string, result?: Record<string, unknown>, code?: string): Promise<void> {
  try { await writeToolAudit(db, context, toolId, toolCallId, outcome, action, result, code); } catch (e) {
    console.error(JSON.stringify({ msg: "audit event not recorded", tool_id: toolId, agent_run_id: context.runId ?? null, error: (e as Error).message }));
  }
}
async function writeToolAudit(db: Db, context: Context, toolId: string, toolCallId: string, outcome: AuditOutcome, action: string, result?: Record<string, unknown>, code?: string): Promise<void> {
  // The run's request ID is the `sendMessage` request that admitted it.
  const requestId = context.runId ? (await db.query<{ request_id: string | null }>("SELECT request_id FROM agent_runs WHERE id = $1", [context.runId])).rows[0]?.request_id ?? null : null;
  const simulationId = typeof result?.simulation_id === "string" ? result.simulation_id : null;
  await recordAudit(db, {
    actorUserId: context.userId, actorKind: "agent_run", action, outcome, workbenchId: context.workbenchId,
    resourceType: simulationId ? "simulation" : "agent_run", resourceId: simulationId ?? context.runId ?? null, requestId,
    details: { tool_id: toolId, tool_call_id: toolCallId, ...(context.runId ? { agent_run_id: context.runId } : {}), ...(code ? { code } : {}) },
  });
}

/**
 * ADR-007: every call is held to the run's user's role *now* (a role change or a disabled account after admission
 * applies to the next call): running the agent at all (owner/editor), then the (base) tool's own permission. A
 * refusal is audited before it's thrown, and before anything about the arguments is looked at.
 */
async function checkCall(db: Db, context: Context, row: ToolRow, toolCallId: string): Promise<void> {
  try {
    await authorize(db, context.userId, context.workbenchId, "agent.run");
    await authorize(db, context.userId, context.workbenchId, row.required_permission);
  } catch (e) {
    if (isDenial(e)) await auditToolCall(db, context, row.tool_id, toolCallId, "denied", auditActionOf(row) ?? "authorization.denied", undefined, (e as { code: string }).code);
    throw e;
  }
}

/**
 * Builtin dispatch without the access check (`checkCall` runs first). An audited tool's refusals and errors are
 * recorded here; its success is recorded by the handler inside the transaction that commits the effect
 * (`run_simulation`: `Simulations.submit`, `toolAudit`; `run_python`: `PythonExecutions.create`), so the effect and its
 * record commit together. A `run_python` call whose execution was recorded has its one event already: how the execution
 * ended (a timeout, a cancel) is on the execution record, not a second audit event.
 */
function audited(db: Db, context: Context, row: ToolRow, tool: PlatformTool): PlatformTool["execute"] {
  const action = auditActionOf(row);
  return async (args, ctx) => {
    if (!action) return tool.execute(args, ctx);
    let result: Awaited<ReturnType<typeof tool.execute>>;
    try {
      result = await tool.execute(args, ctx);
    } catch (e) {
      await auditToolCall(db, context, row.tool_id, ctx.toolCallId, "failed", action, undefined, "interrupted");
      throw e;
    }
    const denied = result.details?.denied === true;
    if (result.isError && typeof result.details?.execution_id !== "string") {
      const code = typeof result.details?.code === "string" ? result.details.code : "internal";
      await auditToolCall(db, context, row.tool_id, ctx.toolCallId, code === "forbidden" || denied ? "denied" : "failed", action, undefined, code);
    }
    // The denial marker is for the audit only: the model and transcript get the same result for a resource that doesn't
    // exist and one the user can't read (AR-11.3).
    if (result.details && "denied" in result.details) {
      const { denied: _marker, ...details } = result.details;
      return { ...result, details };
    }
    return result;
  };
}

/** The Python path's context for one run (`run_python` and script tools). */
function pythonContextFor(db: Db, context: Context, python: PythonOptions | undefined) {
  return {
    executions: new PythonExecutions(db, python?.redis ? { redis: python.redis, events: new WorkbenchEvents(python.redis) } : {}), files: new Files(db), pool: db, config: python?.config ?? loadPythonConfig(), ...context,
    ...(python?.snapshotTimeoutS !== undefined ? { snapshotTimeoutS: python.snapshotTimeoutS } : {}), ...(python?.redis ? { redis: python.redis } : {}), ...(python?.pollMs ? { pollMs: python.pollMs } : {}),
  };
}

// Dispatchers are platform code; Library data cannot register a handler (I-1: the 8 builtin handlers, one preset and
// one script dispatcher).
const HANDLERS = Object.freeze({
  builtin: async (db: Db, row: ToolRow, context: Context, options: BuiltinToolOptions & { python?: PythonOptions }): Promise<PlatformTool> => {
    const { python, ...builtinOptions } = options;
    const pythonContext = pythonContextFor(db, context, python);
    const tool = builtinTool(row.tool_id, row.version, { ...builtinOptions, fileContext: { files: new Files(db), ...context }, simulationContext: { simulations: new Simulations(db), pool: db, ...context }, pythonContext });
    if (!tool) throw new RunConfigError(`tool ${row.tool_id} ${row.version} has no builtin handler`);
    const run = audited(db, context, row, tool);
    return { ...tool, toolId: row.tool_id, execute: async (args, ctx) => {
      await checkCall(db, context, row, ctx.toolCallId);
      return run(args, ctx);
    } };
  },
  preset: async (db: Db, row: ToolRow, context: Context, options: BuiltinToolOptions & { python?: PythonOptions }): Promise<PlatformTool> => {
    const base = await presetBase(db, presetDefinition(row));
    const tool = await HANDLERS.builtin(db, base, context, options);
    const validate = presetInputValidator(row.input_schema);
    const validateMerged = presetInputValidator(base.input_schema);
    const merge = (args: Record<string, unknown>) => ({ ...args, ...structuredClone(row.fixed_arguments) });
    const action = AUDITED_TOOLS[base.tool_id];
    const invalid = async (text: string, toolCallId: string) => {
      if (action) await auditToolCall(db, context, base.tool_id, toolCallId, "failed", action, undefined, "validation_failed");
      return { text, isError: true, details: { code: "validation_failed" } };
    };
    return {
      ...tool, toolId: row.tool_id, name: row.name, label: row.name, description: row.description,
      version: row.version, parameters: row.input_schema, executionInput: merge,
      execute: async (args, ctx) => {
        // Authorised (and a refusal audited) before the arguments are validated (ticket 24).
        await checkCall(db, context, base, ctx.toolCallId);
        if (!validate(args)) return invalid("Invalid preset arguments", ctx.toolCallId);
        const merged = merge(args);
        if (!validateMerged(merged)) return invalid("Invalid merged arguments", ctx.toolCallId);
        return tool.execute(merged, ctx); // the builtin checks again: a role change in between still applies
      },
    };
  },
  // ADR-023, AR-4.7: the definition's code runs as a python_execution job through the run_python path. It needs Python
  // execution enabled on the platform (`tool_disabled` otherwise), not `run_python` in the snapshot.
  script: async (db: Db, row: ToolRow, context: Context, options: BuiltinToolOptions & { python?: PythonOptions }): Promise<PlatformTool> => {
    const tool = scriptTool(row, pythonContextFor(db, context, options.python));
    const run = audited(db, context, row, tool);
    return { ...tool, toolId: row.tool_id, execute: async (args, ctx) => {
      // Authorised (agent.run, then edit in this workbench) before the arguments are looked at (ticket 24).
      await checkCall(db, context, row, ctx.toolCallId);
      return run(args, ctx);
    } };
  },
});

/** Exported for the closed-handler regression test. */
export const TOOL_DISPATCHERS = Object.freeze(Object.keys(HANDLERS));

export async function resolveTool(db: Db, ref: { tool_id: string; version: string }, context: Context, options: BuiltinToolOptions & { python?: PythonOptions } = {}): Promise<PlatformTool> {
  const row = (await db.query<ToolRow>("SELECT * FROM tool_definitions WHERE tool_id=$1 AND version=$2", [ref.tool_id, ref.version])).rows[0];
  if (!row || row.status !== "approved" || (row.owner_workbench_id !== null && row.owner_workbench_id !== context.workbenchId)) throw new RunConfigError("Tool version is not available");
  if (!Object.hasOwn(HANDLERS, row.kind)) throw new RunConfigError(`Unsupported tool handler ${row.kind}`);
  return HANDLERS[row.kind as keyof typeof HANDLERS](db, row, context, options);
}
