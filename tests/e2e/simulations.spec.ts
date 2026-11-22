import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, item, openWorkbench, tree, unique, workbenchIdOf } from "./helpers";

/**
 * Ticket 22 on the mock API: D-06 (cancelling a run with active simulations asks whether to stop them too; default
 * keep them running) and simulation outputs appearing in the File Explorer from the workbench event stream, without
 * a reload. The mock links a simulation to a run through its `x-mock-agent-run` test hook, as if the run's
 * `run_simulation` call had submitted it; `mock_duration_s` makes a mock simulation succeed and write its output.
 */

clearPreferencesEachTest();

const threads = (page: Page) => page.getByRole("region", { name: "Threads" });
const chat = (page: Page) => page.getByTestId("panel-chat");
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });
const stopDialog = (page: Page) => page.getByRole("dialog", { name: "Stop the simulations too?", exact: true });

async function sampleVersion(page: Page) {
  const files = (await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/search?q=sample.csv`)).json()) as { id: string; name: string }[];
  const file = files.find((f) => f.name === "sample.csv")!;
  return ((await (await page.request.get(`/api/v1/files/${file.id}/versions`)).json()) as { id: string }[])[0]!.id;
}
async function submit(page: Page, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await page.request.post("/api/v1/simulations", {
    data: { workbench_id: workbenchIdOf(page), inputs: [{ name: "layout", version_id: await sampleVersion(page) }], parameters, ...extra },
    headers,
  });
  expect(res.status()).toBe(202);
  return (await res.json()) as { id: string; status: string };
}
const simulationStatus = async (page: Page, id: string) => ((await (await page.request.get(`/api/v1/simulations/${id}`)).json()) as { status: string }).status;

/** A live run that has submitted one running simulation. */
async function runWithSimulation(page: Page) {
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await expect(composer(page)).toBeVisible();
  const sent = page.waitForResponse((r) => /\/sessions\/[^/]+\/messages$/.test(r.url()) && r.request().method() === "POST");
  await composer(page).fill(unique("Simulate and summarise"));
  await composer(page).press("Enter");
  const runId = ((await (await sent).json()) as { id: string }).id;
  await expect(chat(page).getByTestId("live-run")).toBeVisible();
  const sim = await submit(page, {}, {}, { "x-mock-agent-run": runId });
  expect(sim.status).toBe("running");
  return { runId, simId: sim.id };
}
const cancelButton = (page: Page) => chat(page).getByRole("button", { name: "Cancel", exact: true });
const cancelRequest = (page: Page) => page.waitForRequest((r) => /\/agent-runs\/[^/]+\/cancel$/.test(r.url()) && r.method() === "POST");

test("cancelling a run with an active simulation asks first; the default keeps it running, and it can be cancelled on its own later", async ({ page }) => {
  const { simId } = await runWithSimulation(page);
  await cancelButton(page).click();
  await expect(stopDialog(page)).toBeVisible();
  await expect(stopDialog(page)).toContainText("This run started a simulation that is still running.");
  const keep = stopDialog(page).getByRole("button", { name: "Keep simulations running", exact: true });
  await expect(keep).toBeFocused(); // the default
  const request = cancelRequest(page);
  await keep.click();
  expect((await request).postDataJSON()).toEqual({ cancel_simulations: false });
  await expect(stopDialog(page)).toHaveCount(0);
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  await expect(chat(page).getByRole("status").filter({ hasText: /^1 simulation keeps running\.$/ })).toBeVisible();
  expect(await simulationStatus(page, simId)).toBe("running");
  expect((await page.request.post(`/api/v1/simulations/${simId}/cancel`)).status()).toBe(202);
  expect(await simulationStatus(page, simId)).toBe("cancelled");
});

test("choosing to stop the simulations too cancels them with the run", async ({ page }) => {
  const { simId } = await runWithSimulation(page);
  await cancelButton(page).click();
  const request = cancelRequest(page);
  await stopDialog(page).getByRole("button", { name: "Stop simulations too", exact: true }).click();
  expect((await request).postDataJSON()).toEqual({ cancel_simulations: true });
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  expect(await simulationStatus(page, simId)).toBe("cancelled");
});

test("Escape leaves the run going and returns focus to Cancel", async ({ page }) => {
  const { simId } = await runWithSimulation(page);
  await cancelButton(page).click();
  await expect(stopDialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(stopDialog(page)).toHaveCount(0);
  await expect(cancelButton(page)).toBeFocused();
  await expect(chat(page).getByTestId("live-run")).toBeVisible();
  // Then the default choice, so the run ends here.
  await cancelButton(page).click();
  await stopDialog(page).getByRole("button", { name: "Keep simulations running", exact: true }).click();
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  await page.request.post(`/api/v1/simulations/${simId}/cancel`);
});

test("a run without simulations is cancelled without asking", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await composer(page).fill(unique("No simulations here"));
  await composer(page).press("Enter");
  await expect(chat(page).getByTestId("live-run")).toBeVisible();
  const request = cancelRequest(page);
  await cancelButton(page).click();
  expect((await request).postData()).toBeNull();
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  await expect(stopDialog(page)).toHaveCount(0);
});

test("a simulation's output appears in the File Explorer from the workbench event stream, without a reload", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await expect(tree(page)).toBeVisible();
  const folder = unique("sim-out");
  await submit(page, { mock_duration_s: 1 }, { output_folder: `/${folder}` });
  await expect(item(page, folder)).toBeVisible({ timeout: 10_000 });
  await item(page, folder).click();
  await expect(item(page, folder)).toHaveAttribute("aria-expanded", "true");
  await expect(item(page, "result.json")).toBeVisible();
});

test("when the run's simulations can't be listed, it still asks instead of cancelling silently", async ({ page }) => {
  const { simId } = await runWithSimulation(page);
  await page.route(/\/api\/v1\/workbenches\/[^/]+\/jobs\?agent_run_id=/, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "internal", message: "unavailable", request_id: "e2e" }) }));
  await cancelButton(page).click();
  await expect(stopDialog(page)).toContainText("This run may have started simulations that are still running (they couldn't be checked).");
  const request = cancelRequest(page);
  await stopDialog(page).getByRole("button", { name: "Stop simulations too", exact: true }).click();
  expect((await request).postDataJSON()).toEqual({ cancel_simulations: true });
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  expect(await simulationStatus(page, simId)).toBe("cancelled");
});
