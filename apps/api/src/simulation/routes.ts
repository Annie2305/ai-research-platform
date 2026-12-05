import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { idempotencyHeaders, jsonOperation, sendIdempotent, type Idempotency } from "../idempotency/idempotency.ts";
import type { Principal } from "../identity/dev-auth.ts";
import { streamWorkbenchEvents } from "../events/workbench-events.ts";
import type { Simulations } from "./simulations.ts";
import type { PythonExecutions } from "../python/executions.ts";

const me = (req: { principal: Principal | null }): Principal => req.principal!;

/** Simulations, jobs and the workbench event stream (contract tags `simulations`, `jobs`, `events`; ticket 22). */
export function registerSimulationRoutes(v1: FastifyInstance, simulations: Simulations, idempotency: Idempotency, deps: { pool: pg.Pool; redis: Redis; python: PythonExecutions }) {
  type SubmitBody = { workbench_id: string; inputs: { version_id: string; name: string }[]; parameters: Record<string, unknown>; output_folder?: string; label?: string };
  v1.post<{ Body: SubmitBody }>(
    "/simulations",
    {
      schema: {
        headers: idempotencyHeaders,
        body: {
          type: "object",
          required: ["workbench_id", "inputs", "parameters"],
          additionalProperties: false,
          properties: {
            workbench_id: { type: "string" },
            inputs: { type: "array", minItems: 1, maxItems: 32, items: { type: "object", required: ["version_id", "name"], additionalProperties: false, properties: { version_id: { type: "string" }, name: { type: "string", pattern: "^[A-Za-z0-9._-]{1,128}$" } } } },
            parameters: { type: "object" },
            output_folder: { type: "string", minLength: 1, maxLength: 4096, pattern: "^/" },
            label: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    // AR-11.4 (handoff › Idempotency): a retry with the key replays the simulation first queued; it never queues a second.
    async (req, reply) => {
      const b = req.body;
      return sendIdempotent(idempotency, req, reply, jsonOperation(
        "submitSimulation", 202,
        { workbench_id: b.workbench_id, inputs: b.inputs, parameters: b.parameters, output_folder: b.output_folder, label: b.label },
        { workbench_id: b.workbench_id },
        (target) => simulations.authorizeSubmit(me(req).id, String(target.workbench_id)),
        (hooks) => simulations.submit(me(req).id, { workbenchId: b.workbench_id, inputs: b.inputs, parameters: b.parameters, ...(b.output_folder !== undefined ? { outputFolder: b.output_folder } : {}), ...(b.label !== undefined ? { label: b.label } : {}) }, { requestId: req.id, guard: hooks.guard, committed: hooks.committed, ...(typeof req.headers["idempotency-key"] === "string" ? { idempotencyKey: req.headers["idempotency-key"] } : {}) }),
      ));
    },
  );
  v1.get<{ Params: { simulationId: string } }>("/simulations/:simulationId", async (req) => simulations.get(me(req).id, req.params.simulationId));
  v1.get<{ Params: { simulationId: string } }>("/simulations/:simulationId/results", async (req) => simulations.results(me(req).id, req.params.simulationId));
  v1.post<{ Params: { simulationId: string } }>("/simulations/:simulationId/cancel", async (req, reply) => reply.status(202).send(await simulations.cancel(me(req).id, req.params.simulationId)));

  v1.get<{ Params: { workbenchId: string }; Querystring: { type?: string; agent_run_id?: string; cursor?: string } }>(
    "/workbenches/:workbenchId/jobs",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { type: { type: "string", enum: ["agent_run", "simulation", "python_execution", "storage_pack", "storage_gc"] }, agent_run_id: { type: "string" }, cursor: { type: "string" } } } } },
    async (req) => simulations.listJobs(me(req).id, req.params.workbenchId, { ...(req.query.type ? { type: req.query.type } : {}), ...(req.query.agent_run_id ? { agentRunId: req.query.agent_run_id } : {}), ...(req.query.cursor ? { cursor: req.query.cursor } : {}) }),
  );
  v1.get<{ Params: { jobId: string } }>("/jobs/:jobId", async (req) => simulations.getJob(me(req).id, req.params.jobId));
  // A Python job's cancel goes to the job-worker through `jobs.cancel_requested_at` (ticket 27); it answers the same Job.
  v1.post<{ Params: { jobId: string } }>("/jobs/:jobId/cancel", async (req, reply) => {
    if (!await deps.python.isPythonJob(req.params.jobId)) return reply.status(202).send(await simulations.cancelJob(me(req).id, req.params.jobId));
    await deps.python.cancelJob(me(req).id, req.params.jobId);
    return reply.status(202).send(await simulations.getJob(me(req).id, req.params.jobId));
  });

  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/events", async (req, reply) => streamWorkbenchEvents(deps, req, reply, me(req).id));
}
