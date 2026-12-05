import { expect, test, type Page } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, contentOrigin, escapeRegExp, item, openFile, openWorkbench, unique, workbenchIdOf } from "./helpers";

/**
 * Ticket 27, AC-15 on the real backend (scenarios 1–6; the preview step is E2E only): the scripted agent reads an
 * attached CSV with `read_file`, analyses it with `run_python` in the real CPU sandbox (the job-worker runs it through a
 * Sandbox Manager that `apps/api/scripts/e2e-job-worker.ts` starts), and the outputs appear in the File Explorer from the
 * workbench event stream. In the Result Viewer the CSV renders as a grid, the PNG through the content origin and the
 * Markdown sanitised; lineage and the execution record carry the code.
 *
 * Needs a container engine. Without one it skips with the reason (playwright.real-backend.config.ts sets
 * E2E_SANDBOX_SKIP_REASON), unless SANDBOX_TESTS_REQUIRED=1, which fails instead.
 */

clearPreferencesEachTest();

const SKIP = process.env.E2E_SANDBOX_SKIP_REASON ?? "";
if (SKIP && process.env.SANDBOX_TESTS_REQUIRED === "1") throw new Error(`SANDBOX_TESTS_REQUIRED=1 but the sandbox can't run: ${SKIP}`);
test.skip(!!SKIP, `no container runtime for the sandbox: ${SKIP}`);

const viewer = (page: Page) => page.getByTestId("panel-viewer");
const activePanel = (page: Page) => viewer(page).getByRole("tabpanel").and(page.locator(":not([hidden])"));
// The `note` column is hostile markup; the analysis copies text cells into report.md, which must render sanitised.
const CSV = "step,temperature,pressure,note\n1,20.5,1.01,<script>window.__xss=1</script>\n2,21.0,1.02,<iframe src=x></iframe>\n3,22.4,1.00,<img src=x onerror=window.__xss=2>\n4,23.1,0.99,plain note\n";

/** Adds read_file and run_python to the open workbench's configuration; returns a function restoring the previous tools. */
async function enableAnalysis(page: Page): Promise<() => Promise<void>> {
  const id = workbenchIdOf(page);
  const catalogue = (await (await page.request.get("/api/v1/catalog/tools")).json()) as { tool_id: string; version: string }[];
  const wanted = ["read_file", "run_python"].map((t) => catalogue.find((c) => c.tool_id === t));
  expect(wanted.every(Boolean), "the catalogue offers read_file and run_python").toBe(true);
  const pick = <T extends Record<string, unknown>>(list: T[] | undefined, keys: string[]) => (list ?? []).map((x) => Object.fromEntries(keys.map((k) => [k, x[k]])));
  let before: Record<string, unknown>[] = [];
  const save = async (change: (configured: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const current = await (await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).json();
    const snap = current.snapshot;
    const res = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, {
      headers: { "if-match": `"${current.version}"` },
      data: {
        model: { catalog_entry_id: snap.model.catalog_entry_id }, parameters: snap.parameters ?? {},
        tools: change(pick(snap.tools, ["tool_id", "version"])), skills: pick(snap.skills, ["skill_id", "version"]),
        ...(snap.prompts ? { prompts: pick(snap.prompts, ["prompt_id", "version"]) } : {}),
      },
    });
    expect(res.status(), await res.text()).toBe(201);
  };
  await save((configured) => {
    before = configured;
    return [...configured.filter((t) => !["read_file", "run_python"].includes(t.tool_id as string)), ...wanted.map((t) => ({ tool_id: t!.tool_id, version: t!.version }))];
  });
  return () => save(() => before);
}

test("an attached CSV is analysed with run_python; the outputs preview as a grid, a content-origin image and sanitised Markdown", async ({ page }) => {
  test.setTimeout(240_000);
  await openWorkbench(page, "CoWoS-AP6");
  const restore = await enableAnalysis(page);
  try {
    const dir = unique("py-data");
    const csv = await apiUpload(page, `/${dir}/data.csv`, CSV);
    const session = (await (await page.request.post("/api/v1/sessions", { data: { workbench_id: workbenchIdOf(page) } })).json()) as { id: string };
    const sent = await page.request.post(`/api/v1/sessions/${session.id}/messages`, { data: { text: "Analyse this CSV", file_refs: [{ version_id: csv.id }] } });
    expect(sent.status(), await sent.text()).toBe(202);
    const runId = ((await sent.json()) as { id: string }).id;

    // The run reads the CSV, runs the analysis in the sandbox and finishes.
    await expect.poll(async () => ((await (await page.request.get(`/api/v1/agent-runs/${runId}`)).json()) as { status: string }).status, { timeout: 180_000, intervals: [1000] }).toBe("succeeded");
    const run = (await (await page.request.get(`/api/v1/agent-runs/${runId}`)).json()) as { tool_executions: { tool_id: string; status: string }[] };
    expect(run.tool_executions.map((t) => [t.tool_id, t.status])).toEqual([["read_file", "succeeded"], ["run_python", "succeeded"]]);
    const jobs = (await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/jobs?agent_run_id=${runId}`)).json()) as { type: string; status: string; python_execution_id: string }[];
    const job = jobs.find((j) => j.type === "python_execution")!;
    expect(job.status).toBe("succeeded");
    const execution = (await (await page.request.get(`/api/v1/python-executions/${job.python_execution_id}`)).json()) as { output_folder: string; code_text: string; code_sha256: string; outputs: { id: string; file_id: string; path: string }[] };
    expect(execution.code_text).toContain("/input/data.csv");
    expect(execution.outputs.map((o) => o.path.split("/").pop())).toEqual(["plot.png", "report.md", "summary.csv"]);

    // The outputs reached the open Explorer through the workbench event stream (no reload).
    const folder = execution.output_folder;
    const parts = folder.split("/").filter(Boolean);
    await expect(item(page, parts[0]!)).toBeVisible({ timeout: 20_000 });
    await openFile(page, `${folder}/summary.csv`);
    const grid = activePanel(page);
    await expect(grid.getByTestId("version-info")).toHaveText(/^v1, Python execution, /);
    await expect(grid.getByRole("columnheader", { name: "mean" })).toBeVisible();
    await expect(grid.getByRole("cell", { name: "temperature", exact: true })).toBeVisible();

    await openFile(page, `${folder}/plot.png`);
    const img = activePanel(page).getByTestId("image-preview");
    await expect(img).toHaveAttribute("src", new RegExp(`^${escapeRegExp(contentOrigin)}/p/`));
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(100);

    await openFile(page, `${folder}/report.md`);
    const md = activePanel(page).getByTestId("markdown-preview");
    await expect(md.getByRole("heading", { name: "Analysis of data.csv" })).toBeVisible();
    await expect(md).toContainText("4 rows, 4 columns.");
    await expect(md.getByRole("heading", { name: "Notes" })).toBeVisible();
    await expect(md).toContainText("plain note");
    // The report really carries the markup (raw bytes), and none of it became live in the viewer.
    const raw = await (await page.request.get(`/api/v1/files/${execution.outputs.find((o) => o.path.endsWith("report.md"))!.file_id}/versions/${execution.outputs.find((o) => o.path.endsWith("report.md"))!.id}/content`)).text();
    expect(raw).toContain("<script>window.__xss=1</script>");
    expect(raw).toContain("<img src=x onerror=window.__xss=2>");
    await expect(md.locator("script, iframe, img, [onerror]")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();

    // Lineage from plot.png reaches the execution (code hash), its input and the run.
    const plot = execution.outputs.find((o) => o.path.endsWith("plot.png"))!;
    const graph = (await (await page.request.get(`/api/v1/lineage/files/${plot.id}`)).json()) as { nodes: { key: string; attributes?: Record<string, unknown> }[] };
    expect(graph.nodes.find((n) => n.key === `sandbox_execution:${job.python_execution_id}`)?.attributes).toMatchObject({ code_sha256: execution.code_sha256 });
    expect(graph.nodes.some((n) => n.key === `file_version:${csv.id}`)).toBe(true);
    expect(graph.nodes.some((n) => n.key === `agent_run:${runId}`)).toBe(true);
  } finally {
    await restore();
  }
});
