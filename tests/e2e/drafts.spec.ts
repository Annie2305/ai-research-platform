import { expect, test, type Locator, type Page } from "@playwright/test";
import { openWorkbench, unique, workbenchIdOf } from "./helpers";

/** HC-03: unsaved Settings and Library drafts survive every dismissal within the workbench, in memory only. */

const common = { scope: "platform", owner_workbench_id: null, status: "approved", forked_from: null, description: "Draft fixture" };
const skill = { ...common, item_id: "draft-skill", skill_id: "draft-skill", kind: "skill", name: "Draft skill", version: "1.0.0", body_md: "Use evidence.", allowed_tools: [], text_resources: {} };
const own = { ...skill, scope: "workbench", item_id: "own-skill", skill_id: "own-skill", name: "Own skill" };
const bundle = { ...common, item_id: "draft-bundle", bundle_id: "draft-bundle", kind: "bundle", name: "Draft bundle", version: "1.0.0", domain: "fixture", manifest: { skills: [{ skill_id: skill.item_id, version: skill.version }], tools: [], prompts: [] } };

type Dismissal = "Close button" | "Escape" | "outside click";
const dismissals: Dismissal[] = ["Close button", "Escape", "outside click"];

async function dismiss(page: Page, dialog: Locator, how: Dismissal) {
  if (how === "Close button") await dialog.getByRole("button", { name: "Close", exact: true }).click();
  else if (how === "Escape") await page.keyboard.press("Escape");
  else await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
}

/** Switches in place (no reload, unlike openWorkbench), so in-memory drafts would still be there. */
async function switchWorkbench(page: Page, name: string) {
  await page.getByRole("button", { name: /^Workbench: / }).click();
  await page.getByRole("menuitem").filter({ hasText: new RegExp(`^${name}`) }).click();
  await expect(page.getByRole("button", { name: `Workbench: ${name}` })).toBeVisible();
}

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog.getByLabel("Instructions", { exact: true })).toBeVisible();
  return dialog;
}

/** Library against fixture items; PUT saves succeed with the draft as the new snapshot unless a test routes it. */
async function libraryFixture(page: Page) {
  await page.route("**/api/v1/workbenches/*/library/items", route => route.request().method() === "GET" ? route.fulfill({ json: { items: [skill, own, bundle] } }) : route.fallback());
  await page.route("**/api/v1/workbenches/*/agent-config/bundle-updates", route => route.fulfill({ json: { items: [] } }));
  let version = 0;
  await page.route("**/api/v1/workbenches/*/agent-config", async route => {
    if (route.request().method() !== "PUT") return route.fallback();
    version = Number(route.request().headers()["if-match"]!.replaceAll('"', "")) + 1;
    await route.fulfill({ status: 201, json: { id: unique("config"), version, created_at: new Date().toISOString(), snapshot: { schema: 2, ...route.request().postDataJSON() } } });
  });
  await openWorkbench(page, "CoWoS-AP6");
}

async function openLibrary(page: Page) {
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Library", exact: true });
  await expect(dialog.getByRole("article", { name: "Draft skill 1.0.0", exact: true })).toBeVisible();
  return dialog;
}

test("a Settings draft survives every dismissal path and is discarded only on request", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  let dialog = await openSettings(page);
  const saved = await dialog.getByLabel("Instructions", { exact: true }).inputValue();
  const text = unique("Unsaved instruction");
  await dialog.getByLabel("Instructions", { exact: true }).fill(text);
  await expect(dialog.getByText("Unsaved changes", { exact: true })).toBeVisible();
  for (const how of dismissals) {
    await dismiss(page, dialog, how);
    dialog = await openSettings(page);
    await expect(dialog.getByLabel("Instructions", { exact: true }), how).toHaveValue(text);
  }
  await dialog.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(saved);
  await expect(dialog.getByText("Unsaved changes", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Discard changes", exact: true })).toHaveCount(0);
  await dismiss(page, dialog, "Escape");
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(saved);
});

test("a saved Settings draft becomes the saved configuration; a failed save keeps edits and feedback", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  let dialog = await openSettings(page);
  await dialog.getByText("Advanced response settings", { exact: true }).click();
  await dialog.getByLabel("Response limit (tokens)", { exact: true }).fill("999999999");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  const alert = () => dialog.getByLabel("Response limit (tokens)", { exact: true }).locator("..").getByRole("alert");
  await expect(alert()).toContainText("max_output_tokens");
  await dismiss(page, dialog, "Escape");
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Response limit (tokens)", { exact: true })).toHaveValue("999999999");
  await expect(alert()).toContainText("max_output_tokens");

  const text = unique("Saved instruction");
  await dialog.getByLabel("Response limit (tokens)", { exact: true }).fill("");
  await dialog.getByLabel("Instructions", { exact: true }).fill(text);
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByText("Settings saved.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Unsaved changes", { exact: true })).toHaveCount(0);
  await dismiss(page, dialog, "Close button");
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(text);
  await expect(dialog.getByText("Unsaved changes", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toBeDisabled();
});

test("a Settings draft stays in its workbench and is not written to browser storage", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  let dialog = await openSettings(page);
  const text = unique("Workbench-only instruction");
  await dialog.getByLabel("Instructions", { exact: true }).fill(text);
  await dismiss(page, dialog, "Escape");
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(stored).not.toContain(text);

  await switchWorkbench(page, "Shared Methods");
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).not.toHaveValue(text);
  await expect(dialog.getByText("Unsaved changes", { exact: true })).toHaveCount(0);
  await dismiss(page, dialog, "Escape");

  await switchWorkbench(page, "CoWoS-AP6");
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(text);
  await page.reload();
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).not.toHaveValue(text);
});

test("a Settings conflict keeps the draft and its version until the owner reloads", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  let dialog = await openSettings(page);
  const mine = unique("My instruction");
  await dialog.getByLabel("Instructions", { exact: true }).fill(mine);
  await dismiss(page, dialog, "outside click");
  // Someone else saves while the draft is closed: reopening must not rebase it onto their version.
  const id = workbenchIdOf(page);
  const current = await (await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).json();
  const theirs = unique("Their instruction");
  const put = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, { headers: { "if-match": `"${current.version}"` }, data: { model: current.snapshot.model, parameters: { workbench_prompt: theirs }, tools: [], skills: [] } });
  expect(put.status()).toBe(201);
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(mine);
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByRole("alert").first()).toBeVisible();
  await dismiss(page, dialog, "Escape");
  dialog = await openSettings(page);
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(mine);
  await expect(dialog.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Reload settings", exact: true }).click();
  await expect(dialog.getByLabel("Instructions", { exact: true })).toHaveValue(theirs);
});

test("a Library snapshot draft and pending bundle review survive every dismissal path", async ({ page }) => {
  await libraryFixture(page);
  let dialog = await openLibrary(page);
  await dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true }).check();
  await expect(dialog.getByText(/· Unsaved draft/)).toBeVisible();
  for (const how of dismissals) {
    await dismiss(page, dialog, how);
    dialog = await openLibrary(page);
    await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true }), how).toBeChecked();
    await expect(dialog.getByText(/· Unsaved draft/)).toBeVisible();
  }
  await dialog.getByRole("button", { name: "Discard draft and reload", exact: true }).click();
  await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true })).not.toBeChecked();
  await dismiss(page, dialog, "Escape");
  dialog = await openLibrary(page);
  await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true })).not.toBeChecked();

  await page.route("**/api/v1/workbenches/*/library/items/*/apply", async route => {
    const { draft } = route.request().postDataJSON();
    await route.fulfill({ json: { draft: { ...draft, skills: bundle.manifest.skills, bundles: [{ bundle_id: bundle.item_id, version: bundle.version }] }, base_etag: '"99"' } });
  });
  await dialog.getByRole("button", { name: "Review bundle" }).click();
  await expect(dialog.getByRole("region", { name: "Review bundle changes" })).toContainText("Add Draft skill");
  await dismiss(page, dialog, "Close button");
  dialog = await openLibrary(page);
  await expect(dialog.getByRole("region", { name: "Review bundle changes" })).toContainText("Add Draft skill");
  await dialog.getByRole("button", { name: "Use bundle draft" }).click();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Configuration saved.");
  await expect(dialog.getByText(/· Unsaved draft/)).toHaveCount(0);
  await dismiss(page, dialog, "Escape");
  // The saved configuration is what reopening shows; there is no draft left to restore.
  await page.unroute("**/api/v1/workbenches/*/agent-config");
  dialog = await openLibrary(page);
  await expect(dialog.getByText(/· Unsaved draft/)).toHaveCount(0);
});

test("a Library snapshot conflict keeps the draft until the owner reloads", async ({ page }) => {
  await libraryFixture(page);
  await page.route("**/api/v1/workbenches/*/agent-config", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 409, json: { code: "version_conflict", message: "Configuration changed. Reload before saving.", request_id: "fixture" } })
    : route.fallback());
  let dialog = await openLibrary(page);
  await dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true }).check();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("version_conflict");
  await dismiss(page, dialog, "outside click");
  dialog = await openLibrary(page);
  await expect(dialog.getByRole("alert")).toContainText("version_conflict");
  await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Save configuration", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Reload Library", exact: true }).click();
  await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true })).not.toBeChecked();
});

test("Library author drafts survive dismissal and are scoped to the edited item", async ({ page }) => {
  await libraryFixture(page);
  let created = 0;
  await page.route("**/api/v1/workbenches/*/library/items", route => {
    if (route.request().method() !== "POST") return route.fallback();
    created++;
    return created === 1
      ? route.fulfill({ status: 422, json: { code: "config_invalid", message: "Skill exceeds rendered byte cap", details: { problems: ["skills: body too large"] }, request_id: "fixture" } })
      : route.fulfill({ status: 201, json: { ...skill, ...route.request().postDataJSON(), scope: "workbench", item_id: "created-skill", skill_id: "created-skill" } });
  });
  let dialog = await openLibrary(page);
  const form = () => dialog.getByRole("form", { name: "Author Library item" });

  // Create: values and the failed-publish feedback survive every dismissal path, including Close form.
  await dialog.getByRole("button", { name: "Create skill", exact: true }).click();
  await form().getByLabel("Name", { exact: true }).fill("Kept skill");
  await form().getByLabel("Description", { exact: true }).fill("Kept description");
  await form().getByLabel("Skill body", { exact: true }).fill("Kept body");
  await form().getByLabel("Text resources (JSON)", { exact: true }).fill("{ not json yet");
  await form().getByRole("button", { name: "Publish item" }).click();
  await expect(form().getByRole("alert")).toContainText("must be valid JSON");
  for (const how of dismissals) {
    await dismiss(page, dialog, how);
    dialog = await openLibrary(page);
    await expect(form().getByLabel("Name", { exact: true }), how).toHaveValue("Kept skill");
    await expect(form().getByLabel("Text resources (JSON)", { exact: true })).toHaveValue("{ not json yet");
    await expect(form().getByRole("alert")).toContainText("must be valid JSON");
  }
  await form().getByRole("button", { name: "Close form", exact: true }).click();
  await expect(form()).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("Item draft kept. Choose the same action again to continue it.");

  // Another item's form starts clean; the original action restores its own draft.
  await dialog.getByRole("button", { name: "Create prompt", exact: true }).click();
  await expect(form().getByLabel("Name", { exact: true })).toHaveValue("");
  await form().getByRole("button", { name: "Close form", exact: true }).click();
  await dialog.getByRole("button", { name: "Create skill", exact: true }).click();
  await expect(form().getByLabel("Name", { exact: true })).toHaveValue("Kept skill");

  // A rejected publish keeps the edits; a successful one clears the draft.
  await form().getByLabel("Text resources (JSON)", { exact: true }).fill("{}");
  await form().getByRole("button", { name: "Publish item" }).click();
  await expect(form().getByRole("alert")).toContainText("config_invalid");
  await expect(form().getByLabel("Skill body", { exact: true })).toHaveValue("Kept body");
  await form().getByRole("button", { name: "Publish item" }).click();
  await expect(form()).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText(/^Published Kept skill · 1\.0\.0/);
  await dialog.getByRole("button", { name: "Create skill", exact: true }).click();
  await expect(form().getByLabel("Name", { exact: true })).toHaveValue("");
  await form().getByRole("button", { name: "Close form", exact: true }).click();

  // New version: scoped to its item, discard restores the item's values.
  const ownArticle = dialog.getByRole("article", { name: "Own skill 1.0.0", exact: true });
  await ownArticle.getByRole("button", { name: "New version", exact: true }).click();
  await expect(form().getByLabel("Version", { exact: true })).toHaveValue("1.0.1");
  await form().getByLabel("Skill body", { exact: true }).fill("Version draft");
  await dismiss(page, dialog, "Escape");
  dialog = await openLibrary(page);
  await expect(form().getByRole("heading")).toHaveText(/^New version skill · Unsaved draft/);
  await expect(form().getByLabel("Skill body", { exact: true })).toHaveValue("Version draft");
  await form().getByRole("button", { name: "Discard draft", exact: true }).click();
  await expect(form().getByLabel("Skill body", { exact: true })).toHaveValue(own.body_md);
  await expect(form().getByRole("button", { name: "Discard draft", exact: true })).toHaveCount(0);
  await form().getByRole("button", { name: "Close form", exact: true }).click();

  // Fork: the forked item gets its own draft; the original item's form is unaffected.
  await page.route("**/api/v1/workbenches/*/library/items/*/fork", route => route.fulfill({ status: 201, json: { ...skill, scope: "workbench", item_id: "forked-skill", skill_id: "forked-skill", name: "Forked skill", forked_from: { item_id: skill.item_id, version: skill.version } } }));
  await dialog.getByRole("article", { name: "Draft skill 1.0.0", exact: true }).getByRole("button", { name: "Fork", exact: true }).click();
  await expect(form().getByLabel("Name", { exact: true })).toHaveValue("Forked skill");
  await form().getByLabel("Description", { exact: true }).fill("Fork draft");
  await dismiss(page, dialog, "outside click");
  dialog = await openLibrary(page);
  await expect(form().getByLabel("Description", { exact: true })).toHaveValue("Fork draft");
  await form().getByRole("button", { name: "Close form", exact: true }).click();
  await ownArticle.getByRole("button", { name: "New version", exact: true }).click();
  await expect(form().getByLabel("Description", { exact: true })).toHaveValue(own.description);
});

test("Library drafts stay in their workbench", async ({ page }) => {
  await libraryFixture(page);
  let dialog = await openLibrary(page);
  await dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true }).check();
  await dialog.getByRole("button", { name: "Create skill", exact: true }).click();
  await dialog.getByRole("form", { name: "Author Library item" }).getByLabel("Name", { exact: true }).fill("Workbench-only skill");
  await dismiss(page, dialog, "Escape");

  await switchWorkbench(page, "Shared Methods");
  dialog = await openLibrary(page);
  await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true })).not.toBeChecked();
  await expect(dialog.getByRole("form", { name: "Author Library item" })).toHaveCount(0);
  await dismiss(page, dialog, "Escape");

  await switchWorkbench(page, "CoWoS-AP6");
  dialog = await openLibrary(page);
  await expect(dialog.getByLabel("Enable Draft skill 1.0.0", { exact: true })).toBeChecked();
  await expect(dialog.getByRole("form", { name: "Author Library item" }).getByLabel("Name", { exact: true })).toHaveValue("Workbench-only skill");
});
