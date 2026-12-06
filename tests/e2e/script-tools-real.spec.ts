import { expect, test } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, item, openFile, unique, workbenchIdOf } from "./helpers";

/**
 * Ticket 36 (ADR-023, AR-4.7, AC-20) on the real backend with the real CPU sandbox: a workbench script tool (authored
 * through the Library API, enabled without run_python) is called by the scripted development model on an attached
 * CSV. The job-worker runs the tool definition's code through the Sandbox Manager that `apps/api/scripts/e2e-job-worker.ts`
 * starts, with the arguments staged at /input/.platform/args.json and the file at /input/data. The output appears in
 * the File Explorer from the workbench event stream and previews as a grid; lineage names the script tool version.
 *
 * Needs a container engine. Without one it skips with the reason (playwright.real-backend.config.ts sets
 * E2E_SANDBOX_SKIP_REASON), unless SANDBOX_TESTS_REQUIRED=1, which fails instead.
 */

clearPreferencesEachTest();

const SKIP = process.env.E2E_SANDBOX_SKIP_REASON ?? "";
if (SKIP && process.env.SANDBOX_TESTS_REQUIRED === "1") throw new Error(`SANDBOX_TESTS_REQUIRED=1 but the sandbox can't run: ${SKIP}`);
test.skip(!!SKIP, `no container runtime for the sandbox: ${SKIP}`);

const CSV = "sample,width_mm\nA,1.5\nB,2.5\nC,3.5\n";
const CODE = `import csv, json
args = json.load(open("/input/.platform/args.json"))
rows = list(csv.DictReader(open("/input/data")))
widths = [float(r["width_mm"]) for r in rows]
with open("/output/widths.csv", "w") as f:
    f.write("label,rows,mean_width_mm\\n")
    f.write("%s,%d,%.2f\\n" % (args.get("label", "data"), len(rows), sum(widths) / len(widths)))
print("summarised", len(rows), "rows")
`;

test("the agent calls a script tool on an attached CSV: the definition's code runs in the sandbox and its output previews", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto("/");
  const created = await page.request.post("/api/v1/workbenches", { data: { name: unique("script-tools") } });
  expect(created.status()).toBe(201);
  const wb = (await created.json()) as { id: string };
  await page.goto(`/w/${wb.id}`);
  const id = workbenchIdOf(page);

  // The script tool: one file parameter (`data`), so the development model calls it with the attachment's version.
  const name = `width_summary_${Math.random().toString(36).slice(2, 8)}`;
  const tool = await page.request.post(`/api/v1/workbenches/${id}/library/items`, { data: {
    kind: "tool", tool_kind: "script", name, description: "Summarises sample widths.", version: "1.0.0", code_text: CODE, timeout_s: 60,
    input_schema: { type: "object", additionalProperties: false, required: ["data"], properties: { data: { type: "string", "x-platform-file": true, description: "The CSV of widths." } } },
  } });
  expect(tool.status(), await tool.text()).toBe(201);
  const script = (await tool.json()) as { item_id: string; code_sha256: string };
  // Enabled with read_file and without run_python.
  const models = (await (await page.request.get("/api/v1/catalog/models")).json()) as { id: string; status: string; provider_id: string }[];
  const model = models.find((m) => m.status === "approved" && m.provider_id === "scripted") ?? models.find((m) => m.status === "approved");
  const saved = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, { headers: { "if-match": '"0"' }, data: {
    model: { catalog_entry_id: model!.id }, parameters: {}, skills: [], tools: [{ tool_id: "read_file", version: "1.0.0" }, { tool_id: script.item_id, version: "1.0.0" }],
  } });
  expect(saved.status(), await saved.text()).toBe(201);

  const csv = await apiUpload(page, "/samples/widths.csv", CSV);
  const session = (await (await page.request.post("/api/v1/sessions", { data: { workbench_id: id } })).json()) as { id: string };
  const sent = await page.request.post(`/api/v1/sessions/${session.id}/messages`, { data: { text: "Summarise these widths", file_refs: [{ version_id: csv.id }] } });
  expect(sent.status(), await sent.text()).toBe(202);
  const runId = ((await sent.json()) as { id: string }).id;

  await expect.poll(async () => ((await (await page.request.get(`/api/v1/agent-runs/${runId}`)).json()) as { status: string }).status, { timeout: 180_000, intervals: [1000] }).toBe("succeeded");
  const run = (await (await page.request.get(`/api/v1/agent-runs/${runId}`)).json()) as { tool_executions: { tool_id: string; status: string }[] };
  expect(run.tool_executions.map((t) => [t.tool_id, t.status])).toEqual([["read_file", "succeeded"], [script.item_id, "succeeded"]]);
  const jobs = (await (await page.request.get(`/api/v1/workbenches/${id}/jobs?agent_run_id=${runId}`)).json()) as { type: string; status: string; python_execution_id: string }[];
  const job = jobs.find((j) => j.type === "python_execution")!;
  expect(job.status).toBe("succeeded");
  const execution = (await (await page.request.get(`/api/v1/python-executions/${job.python_execution_id}`)).json()) as {
    tool_id: string; tool_version: string; code_text: string; code_sha256: string; output_folder: string; inputs: { mount_name: string; version_id: string }[]; outputs: { id: string; path: string }[];
  };
  // The code that ran is the definition's; the file argument was staged under its property name.
  expect(execution).toMatchObject({ tool_id: script.item_id, tool_version: "1.0.0", code_text: CODE, code_sha256: script.code_sha256 });
  expect(execution.inputs).toEqual([{ mount_name: "data", version_id: csv.id, sha256: expect.any(String) }]);
  expect(execution.outputs.map((o) => o.path.split("/").pop())).toEqual(["widths.csv"]);

  // The output reached the open Explorer through the workbench event stream, and previews as a grid.
  const parts = execution.output_folder.split("/").filter(Boolean);
  await expect(item(page, parts[0]!)).toBeVisible({ timeout: 20_000 });
  await openFile(page, `${execution.output_folder}/widths.csv`);
  const grid = page.getByTestId("panel-viewer").getByRole("tabpanel").and(page.locator(":not([hidden])"));
  await expect(grid.getByTestId("version-info")).toHaveText(/^v1, Python execution, /);
  await expect(grid.getByRole("columnheader", { name: "mean_width_mm" })).toBeVisible();
  await expect(grid.getByRole("cell", { name: "2.50", exact: true })).toBeVisible();

  // Lineage from the output names the script tool version, the input, the run and the snapshot.
  const graph = (await (await page.request.get(`/api/v1/lineage/files/${execution.outputs[0]!.id}`)).json()) as { nodes: { key: string; type?: string; attributes?: Record<string, unknown> }[] };
  expect(graph.nodes.find((n) => n.key === `sandbox_execution:${job.python_execution_id}`)?.attributes).toMatchObject({ tool_id: script.item_id, tool_version: "1.0.0", code_sha256: script.code_sha256 });
  expect(graph.nodes.some((n) => n.key === `file_version:${csv.id}`)).toBe(true);
  expect(graph.nodes.some((n) => n.key === `agent_run:${runId}`)).toBe(true);
  expect(graph.nodes.some((n) => n.key.startsWith("agent_config_version:"))).toBe(true);
});
