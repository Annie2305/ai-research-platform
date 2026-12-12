import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, unique } from "./helpers";

clearPreferencesEachTest();

async function workbench(page: Page) {
  await page.goto("/");
  const response = await page.request.post("/api/v1/workbenches", { data: { name: unique("library-ui") } });
  expect(response.status()).toBe(201);
  const wb = await response.json();
  await page.goto(`/w/${wb.id}`);
  return wb.id as string;
}

const SCRIPT_CODE = 'import json\nargs = json.load(open("/input/.platform/args.json"))\nprint(open("/input/data").read()[:80])\n';
const SCRIPT_SCHEMA = '{"type":"object","additionalProperties":false,"required":["data"],"properties":{"data":{"type":"string","x-platform-file":true}}}';

for (const kind of ["skill", "prompt", "tool", "script"] as const) test(`Library creates, versions and forks a ${kind} through the real API`, async ({ page }) => {
  const id = await workbench(page);
  const name = kind === "tool" ? `lookup_${Math.random().toString(36).slice(2, 10)}` : kind === "script" ? `peek_${Math.random().toString(36).slice(2, 10)}` : unique(`UI ${kind}`);
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: `Create ${kind === "tool" ? "preset tool" : kind === "script" ? "script tool" : kind}`, exact: true }).click();
  const form = dialog.getByRole("form", { name: "Author Library item" });
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Description", { exact: true }).fill("Authored through the Library UI");
  if (kind === "skill") await form.getByLabel("Skill body", { exact: true }).fill("Explain the evidence carefully.");
  if (kind === "prompt") await form.getByLabel("Prompt body", { exact: true }).fill("Compare {{sample}} with the baseline.");
  if (kind === "tool") {
    await form.getByLabel("Base tool ID", { exact: true }).fill("mock_lookup");
    await form.getByLabel("Fixed arguments (JSON)", { exact: true }).fill('{"query":"approved query"}');
    await form.getByLabel("Input schema (JSON)", { exact: true }).fill('{"type":"object","properties":{},"required":[],"additionalProperties":false}');
  }
  if (kind === "script") {
    await form.getByLabel("Python code", { exact: true }).fill(SCRIPT_CODE);
    await form.getByLabel("Input schema (JSON)", { exact: true }).fill(SCRIPT_SCHEMA);
    await form.getByLabel("Timeout in seconds", { exact: true }).fill("30");
  }
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  const original = dialog.getByRole("article", { name: `${name} 1.0.0`, exact: true });
  await expect(original).toContainText("Workbench · approved · Disabled");
  const path = `/api/v1/workbenches/${id}/library/items`;
  const first = (await (await page.request.get(path)).json()).items.find((i: { name: string }) => i.name === name);
  expect(first.version).toBe("1.0.0");
  if (kind === "script") {
    expect(first).toMatchObject({ tool_kind: "script", code_text: SCRIPT_CODE, timeout_s: 30, input_schema: JSON.parse(SCRIPT_SCHEMA) });
    await expect(original).toContainText("· script");
  }
  expect((await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).status()).toBe(404);
  await original.getByRole("button", { name: "New version", exact: true }).click();
  await form.getByLabel("Description", { exact: true }).fill("A new immutable version");
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  const revision = dialog.getByRole("article", { name: `${name} 1.0.1`, exact: true });
  await expect(revision).toBeVisible();
  await revision.getByRole("button", { name: "Fork", exact: true }).click();
  await expect(form).toBeVisible();
  await form.getByLabel("Name", { exact: true }).fill(kind === "tool" || kind === "script" ? `${name}_fork` : `${name} fork`);
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Published");
  const items = (await (await page.request.get(path)).json()).items;
  const forked = items.find((i: { forked_from?: { item_id: string }; version: string }) => i.forked_from?.item_id === first.item_id && i.version === "1.0.1");
  expect(forked.forked_from).toEqual({ item_id: first.item_id, version: "1.0.1" });
  expect(items.find((i: { item_id: string; version: string }) => i.item_id === first.item_id && i.version === "1.0.0").description).toBe("Authored through the Library UI");
  // Enabling a revision replaces the old reference, and only saving makes it available.
  await revision.getByLabel(`Enable ${name} 1.0.1`, { exact: true }).check();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Configuration saved.");
  const saved = await (await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).json();
  const refs = saved.snapshot[kind === "tool" || kind === "script" ? "tools" : kind === "skill" ? "skills" : "prompts"];
  expect(refs).toMatchObject([{ [`${kind === "tool" || kind === "script" ? "tool" : kind}_id`]: first.item_id, version: "1.0.1" }]);
  if (kind === "script") {
    // The new version and the fork keep the code (the form carries it over unchanged).
    const versions = (await (await page.request.get(`/api/v1/library/items/${first.item_id}/versions`)).json()).items;
    expect(versions.map((v: { version: string; code_text: string }) => [v.version, v.code_text])).toEqual([["1.0.0", SCRIPT_CODE], ["1.0.1", SCRIPT_CODE]]);
    expect(forked).toMatchObject({ tool_kind: "script", code_text: SCRIPT_CODE });
  }
  if (kind === "prompt") {
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("region", { name: "Threads" }).getByRole("button", { name: "New chat", exact: true }).click();
    await page.getByRole("button", { name: "Insert prompt", exact: true }).click();
    await page.getByLabel("Message prompt", { exact: true }).selectOption(`${first.item_id}:1.0.1`);
    await page.getByLabel("Variable sample", { exact: true }).fill("AP6");
    await page.getByRole("button", { name: "Insert into message", exact: true }).click();
    await expect(page.getByLabel("Message", { exact: true })).toHaveValue("Compare AP6 with the baseline.");
  }
});

test("Library applies a bundle as a draft, saves customised provenance and exposes explicit updates", async ({ page }) => {
  const id = await workbench(page);
  const path = `/api/v1/workbenches/${id}/library/items`;
  const skillResponse = await page.request.post(path, { data: { kind: "skill", name: unique("bundle-skill"), description: "Bundle skill", version: "1.0.0", body_md: "Use evidence." } });
  expect(skillResponse.status()).toBe(201);
  const skill = await skillResponse.json();
  const data = { kind: "bundle", name: unique("ui-bundle"), description: "Bundle fixture", domain: "test", version: "1.0.0", manifest: { skills: [{ skill_id: skill.item_id, version: skill.version }], tools: [], prompts: [] } };
  const bundleResponse = await page.request.post(path, { data });
  expect(bundleResponse.status()).toBe(201);
  const bundle = await bundleResponse.json();
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("article", { name: `${bundle.name} 1.0.0`, exact: true }).getByRole("button", { name: "Review bundle", exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Review bundle changes" })).toContainText(`Add ${skill.name}`);
  expect((await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).status()).toBe(404);
  await dialog.getByRole("button", { name: "Use bundle draft", exact: true }).click();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Configuration saved.");
  let saved = await (await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).json();
  expect(saved.snapshot.bundles).toEqual([{ bundle_id: bundle.item_id, version: "1.0.0", customised: false }]);
  await dialog.getByLabel(`Enable ${skill.name} 1.0.0`, { exact: true }).uncheck();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Saved bundle provenance" })).toContainText("customised");
  const newer = await page.request.post(`/api/v1/library/items/${bundle.item_id}/versions`, { data: { ...data, version: "2.0.0" } });
  expect(newer.status()).toBe(201);
  await dialog.getByRole("button", { name: "Discard draft and reload", exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Saved bundle provenance" })).toContainText("update available (2.0.0)");
  saved = await (await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).json();
  expect(saved.snapshot.bundles).toEqual([{ bundle_id: bundle.item_id, version: "1.0.0", customised: true }]);
  // Opening another owner's draft, then saving elsewhere, must surface a real If-Match conflict.
  const conflictSave = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, { headers: { "if-match": `"${saved.version}"` }, data: { model: { catalog_entry_id: saved.snapshot.model.catalog_entry_id }, parameters: {}, skills: [], tools: [], bundles: [{ bundle_id: bundle.item_id, version: "1.0.0" }] } });
  expect(conflictSave.status()).toBe(201);
  await dialog.getByLabel(`Enable ${skill.name} 1.0.0`, { exact: true }).check();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("version_conflict");
});
