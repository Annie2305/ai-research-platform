import { expect, test } from "@playwright/test";
import { clearPreferencesEachTest, unique } from "./helpers";

clearPreferencesEachTest();

test("Settings preserves Library prompt and bundle versions and withdrawal blocks a new run without losing history", async ({ page }) => {
  await page.goto("/");
  const wbResponse = await page.request.post("/api/v1/workbenches", { data: { name: unique("library-settings") } });
  expect(wbResponse.status()).toBe(201);
  const wb = await wbResponse.json();
  const library = `/api/v1/workbenches/${wb.id}/library/items`;
  const refs: { prompt_id: string; version: string }[] = [];
  for (const kind of ["system", "message"] as const) {
    const response = await page.request.post(library, { data: {
      kind: "prompt", prompt_kind: kind, name: unique(`library-${kind}`), description: "Ticket 30 regression", version: "1.0.0",
      body: kind === "system" ? "Explain evidence and uncertainty clearly." : "Compare {{sample}} with the baseline.",
      variables: kind === "message" ? ["sample"] : [],
    } });
    expect(response.status(), await response.text()).toBe(201);
    const prompt = await response.json();
    refs.push({ prompt_id: prompt.item_id, version: prompt.version });
  }
  const configPath = `/api/v1/workbenches/${wb.id}/agent-config`;
  const currentResponse = await page.request.get(configPath);
  expect(currentResponse.status()).toBe(404); // Authoring alone never creates or enables a snapshot.
  const models = await (await page.request.get("/api/v1/catalog/models")).json();
  const model = models.find((m: { provider_id: string; status: string }) => m.provider_id === "scripted" && m.status === "approved");
  const bundleResponse = await page.request.post(library, { data: {
    kind: "bundle", name: unique("settings-bundle"), description: "Ticket 31 regression", domain: "fixture", version: "1.0.0",
    manifest: { skills: [], tools: [], prompts: refs },
  } });
  expect(bundleResponse.status(), await bundleResponse.text()).toBe(201);
  const bundle = await bundleResponse.json();
  const applied = await page.request.post(`${library}/${bundle.item_id}/apply`, { data: {
    version: "1.0.0", draft: { model: { catalog_entry_id: model.id }, parameters: {}, tools: [], skills: [] },
  } });
  expect(applied.status(), await applied.text()).toBe(200);
  const { draft: input, base_etag } = await applied.json();
  expect(base_etag).toBe('"0"');
  expect((await page.request.get(configPath)).status()).toBe(404);
  const enabled = await page.request.put(configPath, { headers: { "if-match": '"0"' }, data: input });
  expect(enabled.status(), await enabled.text()).toBe(201);
  const previous = await enabled.json();

  await page.goto(`/w/${wb.id}`);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("Workbench prompt", { exact: true }).fill("Use concise explanations.");
  await page.getByRole("button", { name: "Save new version", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Configuration saved.");
  const saved = await (await page.request.get(configPath)).json();
  expect(saved.snapshot.schema).toBe("agent-config-snapshot/2");
  expect(saved.snapshot.prompts).toEqual(previous.snapshot.prompts);
  expect(saved.snapshot.bundles).toEqual([{ bundle_id: bundle.item_id, version: "1.0.0", customised: false }]);
  const newer = await page.request.post(`/api/v1/library/items/${bundle.item_id}/versions`, { data: {
    kind: "bundle", name: bundle.name, description: bundle.description, domain: bundle.domain, version: "2.0.0",
    manifest: { skills: [], tools: [], prompts: [] },
  } });
  expect(newer.status(), await newer.text()).toBe(201);
  const updates = await page.request.get(`${configPath}/bundle-updates`);
  expect(updates.status()).toBe(200);
  expect((await updates.json()).items).toEqual([{ bundle_id: bundle.item_id, version: "1.0.0", latest_version: "2.0.0", update_available: true }]);
  expect((await (await page.request.get(configPath)).json()).snapshot).toEqual(saved.snapshot);

  const withdrawn = await page.request.post(`/api/v1/library/items/${refs[0]!.prompt_id}/versions/1.0.0/withdraw`);
  expect(withdrawn.status()).toBe(200);
  const sessionResponse = await page.request.post("/api/v1/sessions", { data: { workbench_id: wb.id } });
  expect(sessionResponse.status()).toBe(201);
  const session = await sessionResponse.json();
  const rejected = await page.request.post(`/api/v1/sessions/${session.id}/messages`, { data: { text: "Explain the current evidence." } });
  expect(rejected.status()).toBe(422);
  expect((await rejected.json()).code).toBe("config_invalid");
  expect((await (await page.request.get(`/api/v1/sessions/${session.id}/transcript`)).json()).items).toEqual([]);
  const historical = await page.request.get(`/api/v1/agent-config-versions/${previous.id}`);
  expect(historical.status()).toBe(200);
  expect((await historical.json()).snapshot.prompts).toEqual(previous.snapshot.prompts);
});
