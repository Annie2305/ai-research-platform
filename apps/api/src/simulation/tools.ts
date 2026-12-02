import { Ajv } from "ajv";
import type { PlatformTool } from "@arp/agent-runtime";
import type pg from "pg";
import { ApiProblem } from "../errors.ts";
import type { Simulations } from "./simulations.ts";

/**
 * The asynchronous simulation tools (agent-tools.md; AR-4.2, PR-7.5, ADR-018/024). `run_simulation` records a
 * `simulation` job and returns at once; the job-worker runs it. The model polls `get_simulation_status` and reads
 * `get_simulation_results` (committed workbench files) when it has succeeded. Every call stays inside the run's
 * workbench: another workbench's simulation is `not_found`, and so is its input version unless a grant to this
 * workbench or the user reaches it (ticket 25).
 */
export const SIMULATION_TOOL_IDS = ["run_simulation", "get_simulation_status", "get_simulation_results"] as const;
export type SimulationToolId = typeof SIMULATION_TOOL_IDS[number];

export interface SimulationToolContext {
  simulations: Simulations;
  /** Finds the `tool_executions` row the runner wrote for this call (lineage: tool_execution `invoked` simulation_run). */
  pool: pg.Pool;
  userId: string;
  workbenchId: string;
  runId?: string;
}

const uuid = { type: "string", format: "uuid" };
const parameters: Record<SimulationToolId, Record<string, unknown>> = {
  run_simulation: {
    type: "object", additionalProperties: false, required: ["inputs", "parameters"],
    properties: {
      inputs: { type: "array", minItems: 1, maxItems: 32, items: { type: "object", additionalProperties: false, required: ["version_id", "name"], properties: { version_id: uuid, name: { type: "string", pattern: "^[A-Za-z0-9._-]{1,128}$" } } } },
      parameters: { type: "object", description: "Validated against the simulator's parameter schema." },
      label: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
  get_simulation_status: { type: "object", additionalProperties: false, required: ["simulation_id"], properties: { simulation_id: uuid } },
  get_simulation_results: { type: "object", additionalProperties: false, required: ["simulation_id"], properties: { simulation_id: uuid } },
};
const descriptions: Record<SimulationToolId, string> = {
  run_simulation: "Submit a simulation on exact input file versions (version_id from list_files/read_file) with simulator parameters. Returns at once with a simulation_id; poll get_simulation_status.",
  get_simulation_status: "Status and progress of a simulation: queued, running, succeeded, failed (with a structured error) or cancelled.",
  get_simulation_results: "The output files of a succeeded simulation (paths and version IDs in this workbench). Read them with read_file.",
};
const ajv = new Ajv({ strict: false, validateFormats: false });
const validators = Object.fromEntries(SIMULATION_TOOL_IDS.map(id => [id, ajv.compile(parameters[id])]));

export function simulationTool(name: SimulationToolId, context?: SimulationToolContext): PlatformTool {
  return {
    name, label: name, version: "1.0.0", description: descriptions[name], parameters: parameters[name], replay: name === "run_simulation" ? "never" : "safe",
    execute: async (args, invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        if (!validators[name]!(args)) throw new ApiProblem(422, "validation_failed", "Invalid simulation tool arguments");
        if (!context) throw new Error("Simulation tool context missing");
        const { simulations, userId: user, workbenchId: wb } = context;
        let result: Record<string, unknown>;
        if (name === "run_simulation") {
          const toolExecutionId = context.runId
            ? (await context.pool.query<{ id: string }>("SELECT id FROM tool_executions WHERE agent_run_id = $1 AND tool_call_id = $2", [context.runId, invocation.toolCallId])).rows[0]?.id
            : undefined;
          const s = await simulations.submit(user, {
            workbenchId: wb, inputs: args.inputs as { version_id: string; name: string }[], parameters: args.parameters as Record<string, unknown>,
            ...(args.label !== undefined ? { label: args.label as string } : {}),
          }, { ...(context.runId ? { agentRunId: context.runId } : {}), ...(toolExecutionId ? { toolExecutionId } : {}), toolAudit: { toolId: name, toolCallId: invocation.toolCallId } });
          result = { simulation_id: s.id, job_id: s.job_id, status: s.status };
        } else if (name === "get_simulation_status") {
          const s = await simulations.get(user, args.simulation_id as string, wb);
          result = {
            simulation_id: s.id, status: s.status,
            ...(typeof s.progress === "number" ? { progress: s.progress } : {}),
            ...(s.simulator_version ? { simulator_version: s.simulator_version } : {}),
            ...(s.error && s.status === "failed" ? { error: { category: s.error.category, code: s.error.code, message: s.error.message } } : {}),
            ...(s.cancel_status ? { cancel_status: s.cancel_status } : {}),
          };
        } else {
          let r;
          try {
            r = await simulations.results(user, args.simulation_id as string, wb);
          } catch (e) {
            // agent-tools.md: results of a simulation that hasn't succeeded are `validation_failed`.
            if (e instanceof ApiProblem && e.status === 409) throw new ApiProblem(422, "validation_failed", e.message, e.details);
            throw e;
          }
          result = { simulation_id: r.simulation_id, simulator_version: r.simulator_version, outputs: r.outputs.map(o => ({ path: o.path, file_id: o.file_id, version_id: o.id, version: o.version, media_type: o.media_type, size: o.size, sha256: o.sha256 })) };
        }
        return { text: JSON.stringify(result), details: result };
      } catch (error) {
        if (error instanceof ApiProblem) {
          const message = error.code === "simulator_unavailable" ? "The simulator isn't available yet; try again later" : error.message;
          return { text: JSON.stringify({ code: error.code, message, ...(error.details ? { details: error.details } : {}) }), isError: true, details: { code: error.code } };
        }
        if (invocation.signal?.aborted) throw error;
        return { text: JSON.stringify({ code: "internal", message: "Simulation operation failed" }), isError: true, details: { code: "internal" } };
      }
    },
  };
}
