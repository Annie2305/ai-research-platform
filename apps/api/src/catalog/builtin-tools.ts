import { FILE_TOOL_IDS, fileTool, type FileToolContext } from "../files/tools.ts";
import type { PlatformTool } from "@arp/agent-runtime";
import type pg from "pg";
import { MOCK_TOOL_ID, MOCK_TOOL_VERSION, mockLookupTool } from "../agent-worker/mock-tool.ts";
import { SIMULATION_TOOL_IDS, simulationTool, type SimulationToolContext } from "../simulation/tools.ts";

/**
 * Builtin tools: implemented in code, published as `tool_definitions` rows (AR-4.4). `syncBuiltinTools` runs on
 * deploy (after migrations) and inserts any missing version; existing rows are immutable and left alone.
 * The tool registry builds a run's tools from the snapshot's `(tool_id, version)` pairs through `builtinTool`.
 */
export interface BuiltinToolOptions {
  /** Development knob for the mock tool (cancellation tests). */
  mockDelayMs?: number;
  fileContext?: FileToolContext;
  simulationContext?: SimulationToolContext;
}

interface BuiltinSpec {
  toolId: string;
  version: string;
  requiredPermission: string;
  timeoutMs: number;
  build: (options: BuiltinToolOptions) => PlatformTool;
}

const BUILTINS: BuiltinSpec[] = [
  ...FILE_TOOL_IDS.map(toolId => ({ toolId, version: "1.0.0", requiredPermission: toolId === "write_file" ? "file.write" : "workbench.read", timeoutMs: 30_000, build: (o: BuiltinToolOptions) => fileTool(toolId, o.fileContext) })),
  // agent-tools.md: run_simulation 30 s (submit only), get_simulation_status 10 s, get_simulation_results 30 s.
  ...SIMULATION_TOOL_IDS.map(toolId => ({ toolId, version: "1.0.0", requiredPermission: toolId === "run_simulation" ? "simulation.submit" : "workbench.read", timeoutMs: toolId === "get_simulation_status" ? 10_000 : 30_000, build: (o: BuiltinToolOptions) => simulationTool(toolId, o.simulationContext) })),
  {
    toolId: MOCK_TOOL_ID,
    version: MOCK_TOOL_VERSION,
    requiredPermission: "agent.run",
    timeoutMs: 30_000,
    build: (o) => mockLookupTool({ delayMs: o.mockDelayMs ?? 0 }),
  },
];

export const BUILTIN_HANDLER_IDS = Object.freeze(BUILTINS.map((spec) => spec.toolId));

export function builtinTool(toolId: string, version: string, options: BuiltinToolOptions = {}): PlatformTool | undefined {
  return BUILTINS.find((b) => b.toolId === toolId && b.version === version)?.build(options);
}

export async function syncBuiltinTools(db: Pick<pg.Pool, "query">): Promise<void> {
  for (const spec of BUILTINS) {
    const tool = spec.build({});
    await db.query(
      `INSERT INTO tool_definitions (tool_id, version, kind, name, description, input_schema, required_permission, replay, timeout_ms, status)
       VALUES ($1, $2, 'builtin', $3, $4, $5::jsonb, $6, $7, $8, 'approved')
       ON CONFLICT (tool_id, version) DO NOTHING`,
      [spec.toolId, spec.version, tool.name, tool.description, JSON.stringify(tool.parameters), spec.requiredPermission, tool.replay, spec.timeoutMs],
    );
  }
}
