import { randomUUID } from "node:crypto";
import type { Job, Role, Simulation } from "@arp/shared-types";
import { Conflict, Forbidden, NotFound, ValidationFailed } from "./errors.ts";

/**
 * Simulations and their jobs in the mock (contract `simulations`/`jobs`, ticket 22), enough for the UI and the D-06
 * cancel choice. There is no simulator behind it: a submitted simulation stays `running` until it is cancelled, or,
 * with `parameters.mock_duration_s` (as for the Mock Simulator), succeeds after that many seconds by writing
 * `<output_folder>/result.json` and publishing `file_version_created` and `job_status_changed` on the workbench stream.
 * `parameters.mock_ignore_cancel: true` makes it refuse cancellation (`not_cancellable`), like the Mock Simulator.
 * Test hook (like `x-mock-user`): `x-mock-agent-run: <run id>` on submit links the simulation to one of the caller's
 * active runs, as if that run's `run_simulation` tool had submitted it.
 */

interface Stored {
  sim: Simulation;
  ownerId: string;
  ignoreCancel: boolean;
  /** The committed output, once it succeeded. */
  output?: { id: string; file_id: string; version: number; path: string; name: string; size: number; media_type: string; sha256: string };
}
interface Deps {
  roleOf: (userId: string, workbenchId: string) => Role | undefined;
  runContext: (runId: string) => { userId: string; workbenchId: string; active: boolean } | undefined;
  /** An input version in this workbench, with its SHA-256; undefined if there is none. */
  version: (workbenchId: string, versionId: string) => { sha256: string } | undefined;
  /** Commits an output file for the simulation's submitter. */
  /** Commits an output file for the simulation's submitter, with `simulation_run` provenance. */
  writeOutput: (userId: string, workbenchId: string, path: string, bytes: Buffer, simulationId: string) => { file_id: string; version_id: string; version: number; size: number; media_type: string; sha256: string };
  publish: (workbenchId: string, type: "file_version_created" | "job_status_changed", data: Record<string, unknown>) => void;
}
export type RunSimulationOutcome = "kept_running" | "cancel_requested" | "cancelled" | "not_cancellable";

const MOCK_SIMULATOR_VERSION = "mock-1.0.0";

export class MockSimulations {
  private sims = new Map<string, Stored>();
  constructor(private deps: Deps) {}

  private readable(userId: string, id: string, by: "simulation" | "job" = "simulation"): Stored {
    const s = by === "simulation" ? this.sims.get(id) : [...this.sims.values()].find((x) => x.sim.job_id === id);
    if (!s || !this.deps.roleOf(userId, s.sim.workbench_id!)) throw new NotFound();
    return s;
  }
  private view(s: Stored, userId: string): Simulation {
    const sim = structuredClone(s.sim);
    // An input whose version the Trash purge removed keeps its name only, as on the API (HC-06).
    sim.inputs = sim.inputs?.map((i) => (i.version_id && this.deps.version(sim.workbench_id!, i.version_id) ? i : { name: i.name, version_id: null, sha256: null }));
    return s.ownerId === userId ? sim : { ...sim, agent_run_id: null, tool_execution_id: null };
  }
  private job(s: Stored, userId: string): Job {
    const v = this.view(s, userId);
    return {
      id: v.job_id!, workbench_id: v.workbench_id!, type: "simulation", status: v.status!, progress: v.progress ?? null, failure_code: v.failure_code ?? null,
      error: v.error ?? null, agent_run_id: v.agent_run_id ?? null, simulation_id: v.id!, cancel_requested: !!v.cancel_requested, cancel_status: v.cancel_status ?? null,
      attempt: 1, created_at: v.created_at!, started_at: v.started_at ?? null, ended_at: v.ended_at ?? null,
    };
  }

  /** Input versions of queued or running simulations: the Trash purge leaves them until the run ends (HC-06). */
  pinnedVersionIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.sims.values()) {
      if (s.sim.status === "queued" || s.sim.status === "running") for (const i of s.sim.inputs ?? []) if (i.version_id) ids.add(i.version_id);
    }
    return ids;
  }

  assertCanSubmit(userId: string, workbenchId: string): void {
    const role = this.deps.roleOf(userId, workbenchId);
    if (!role) throw new NotFound();
    if (role === "viewer") throw new Forbidden();
  }

  submit(userId: string, body: { workbench_id: string; inputs: { version_id: string; name: string }[]; parameters: Record<string, unknown>; output_folder?: string; label?: string }, agentRunId?: string): Simulation {
    this.assertCanSubmit(userId, body.workbench_id);
    if (agentRunId !== undefined) {
      const run = this.deps.runContext(agentRunId);
      if (!run || run.userId !== userId || run.workbenchId !== body.workbench_id || !run.active) throw new ValidationFailed("x-mock-agent-run must name one of your active runs in this workbench");
    }
    const inputs = body.inputs.map((i) => {
      const v = this.deps.version(body.workbench_id, i.version_id);
      if (!v) throw new NotFound();
      return { name: i.name, version_id: i.version_id, sha256: v.sha256 };
    });
    const id = randomUUID();
    const now = new Date().toISOString();
    const sim: Simulation = {
      id, job_id: randomUUID(), workbench_id: body.workbench_id, status: "running", progress: 0.1, simulator_version: MOCK_SIMULATOR_VERSION,
      parameters: body.parameters, inputs, output_folder: body.output_folder ?? `/simulations/${id}`, label: body.label ?? null,
      agent_run_id: agentRunId ?? null, tool_execution_id: null, cancel_requested: false, cancel_status: null, failure_code: null, error: null,
      created_at: now, started_at: now, ended_at: null,
    };
    const stored: Stored = { sim, ownerId: userId, ignoreCancel: body.parameters.mock_ignore_cancel === true };
    this.sims.set(id, stored);
    this.status(stored);
    const duration = body.parameters.mock_duration_s;
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
      setTimeout(() => this.complete(stored), Math.min(duration, 3600) * 1000).unref?.();
    }
    return this.view(stored, userId);
  }

  private status(s: Stored) {
    this.deps.publish(s.sim.workbench_id!, "job_status_changed", { job_id: s.sim.job_id, type: "simulation", simulation_id: s.sim.id, status: s.sim.status, progress: s.sim.progress ?? null });
  }
  /** Runs from a timer, outside any request: a failed commit (workbench gone, a file in the way) fails the simulation. */
  private complete(s: Stored) {
    if (s.sim.status !== "running") return;
    const path = `${s.sim.output_folder!.replace(/\/+$/, "")}/result.json`;
    let out: ReturnType<Deps["writeOutput"]>;
    try {
      out = this.deps.writeOutput(s.ownerId, s.sim.workbench_id!, path, Buffer.from(`${JSON.stringify({ synthetic: true, simulation_id: s.sim.id, parameters: s.sim.parameters }, null, 2)}\n`), s.sim.id!);
    } catch (e) {
      Object.assign(s.sim, {
        status: "failed", failure_code: "input_validation", ended_at: new Date().toISOString(),
        error: { category: "input_validation", code: "output_commit_failed", message: `The outputs couldn't be saved: ${e instanceof Error && e.message ? e.message : (e as Error)?.constructor?.name ?? "error"}`, retryable: false },
      });
      try { this.status(s); } catch { /* a removed workbench has no stream to tell */ }
      return;
    }
    s.output = { id: out.version_id, file_id: out.file_id, version: out.version, path, name: "result.json", size: out.size, media_type: out.media_type, sha256: out.sha256 };
    Object.assign(s.sim, { status: "succeeded", progress: 1, ended_at: new Date().toISOString() });
    this.deps.publish(s.sim.workbench_id!, "file_version_created", { file_id: out.file_id, version_id: out.version_id, version: out.version, path, provenance: { kind: "simulation_run", ref: s.sim.id } });
    this.status(s);
  }

  get(userId: string, id: string): Simulation { return this.view(this.readable(userId, id), userId); }
  getJob(userId: string, jobId: string): Job { return this.job(this.readable(userId, jobId, "job"), userId); }
  /** Newest first, at most 200; `cursor` is the last job ID of the previous page (in this workbench, like the real API). */
  listJobs(userId: string, workbenchId: string, agentRunId?: string, type?: string, cursor?: string): Job[] {
    if (!this.deps.roleOf(userId, workbenchId)) throw new NotFound();
    if (type !== undefined && type !== "simulation") return []; // only simulation jobs exist
    const all = [...this.sims.values()]
      .filter((s) => s.sim.workbench_id === workbenchId && (agentRunId === undefined || (s.sim.agent_run_id === agentRunId && s.ownerId === userId)))
      .sort((a, b) => b.sim.created_at!.localeCompare(a.sim.created_at!) || b.sim.job_id!.localeCompare(a.sim.job_id!));
    let start = 0;
    if (cursor !== undefined) {
      const at = [...this.sims.values()].findIndex((s) => s.sim.job_id === cursor && s.sim.workbench_id === workbenchId);
      if (at < 0) throw new ValidationFailed("cursor is not valid", { field: "cursor" });
      start = all.findIndex((s) => s.sim.job_id === cursor) + 1;
    }
    return all.slice(start, start + 200).map((s) => this.job(s, userId));
  }
  /** Like the real API: the output file versions, with their path and `simulation_run` provenance. */
  results(userId: string, id: string) {
    const s = this.readable(userId, id);
    if (s.sim.status !== "succeeded" || !s.output) throw new Conflict("conflict", `The simulation hasn't succeeded (status ${s.sim.status})`);
    // A purged output version is gone from the results, as on the API (HC-06).
    const outputs = this.deps.version(s.sim.workbench_id!, s.output.id) ? [{ ...s.output, provenance: { kind: "simulation_run", ref: s.sim.id!, user_id: s.ownerId } }] : [];
    return { simulation_id: s.sim.id!, simulator_version: s.sim.simulator_version ?? null, outputs };
  }

  /** The job cancel path: a cancellable simulation ends `cancelled`; one that refuses is `not_cancellable`. */
  cancelJob(userId: string, jobId: string): Job {
    const s = this.readable(userId, jobId, "job");
    if (this.deps.roleOf(userId, s.sim.workbench_id!) === "viewer") throw new Forbidden();
    if (s.sim.status === "succeeded" || s.sim.status === "failed" || s.sim.status === "cancelled") throw new Conflict("run_terminal", "The simulation has already finished");
    if (s.ignoreCancel) {
      s.sim.cancel_requested = true;
      s.sim.cancel_status = "rejected";
      throw new Conflict("not_cancellable", "The simulator refused to cancel this simulation; it will continue.");
    }
    Object.assign(s.sim, {
      status: "cancelled", cancel_requested: true, cancel_status: "accepted", ended_at: new Date().toISOString(),
      error: { category: "cancelled", code: "cancelled", message: "The run was cancelled on request.", retryable: false },
    });
    this.status(s);
    return this.job(s, userId);
  }
  cancel(userId: string, id: string): Simulation {
    const s = this.readable(userId, id);
    this.cancelJob(userId, s.sim.job_id!);
    return this.view(s, userId);
  }

  /** D-06: the run's active simulations, stopped through the job cancel path when `stop`, else left running. */
  forRunCancel(userId: string, runId: string, stop: boolean): { simulation_id: string; job_id: string; outcome: RunSimulationOutcome }[] {
    const active = [...this.sims.values()].filter((s) => s.sim.agent_run_id === runId && (s.sim.status === "queued" || s.sim.status === "running"));
    return active.map((s) => {
      const ref = { simulation_id: s.sim.id!, job_id: s.sim.job_id! };
      if (!stop) return { ...ref, outcome: "kept_running" as const };
      try {
        this.cancelJob(userId, s.sim.job_id!);
        return { ...ref, outcome: "cancelled" as const };
      } catch (e) {
        if (e instanceof Conflict && e.code === "not_cancellable") return { ...ref, outcome: "not_cancellable" as const };
        return { ...ref, outcome: "kept_running" as const };
      }
    });
  }
}
