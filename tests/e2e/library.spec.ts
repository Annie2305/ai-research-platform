import { expect, test, type Page } from "@playwright/test";
import { openWorkbench } from "./helpers";

const common = { scope: "platform", owner_workbench_id: null, status: "approved", forked_from: null, description: "Library browser fixture" };
const skill = { ...common, item_id: "skill-fixture", skill_id: "skill-fixture", kind: "skill", name: "Evidence skill", version: "1.0.0", body_md: "Use evidence.", allowed_tools: [], text_resources: {} };
const prompt = { ...common, item_id: "prompt-fixture", prompt_id: "prompt-fixture", kind: "prompt", name: "Compare samples", version: "1.0.0", prompt_kind: "message", body: "Compare {{sample}} with {{baseline}}. Recheck {{sample}}.", variables: ["sample", "baseline"] };
const bundle = { ...common, item_id: "bundle-fixture", bundle_id: "bundle-fixture", kind: "bundle", name: "Evidence bundle", version: "1.0.0", domain: "fixture", manifest: { skills: [{ skill_id: skill.item_id, version: skill.version }], tools: [], prompts: [] } };

async function fixture(page: Page, role: "owner" | "editor" | "viewer" = "owner") {
  await page.route("**/api/v1/workbenches/*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, my_role: role } });
  });
  await page.route("**/api/v1/workbenches/*/library/items", route => route.fulfill({ json: { items: [skill, prompt, bundle] } }));
  await page.route("**/api/v1/workbenches/*/agent-config/bundle-updates", route => route.fulfill({ json: { items: [] } }));
  await openWorkbench(page, "CoWoS-AP6");
}

test("bundle review is unsaved, cancellation preserves the draft, conflicts require reload", async ({ page }) => {
  await fixture(page);
  let writes = 0;
  await page.route("**/api/v1/workbenches/*/library/items/*/apply", async route => {
    const { draft } = route.request().postDataJSON();
    await route.fulfill({ json: { draft: { ...draft, skills: bundle.manifest.skills, bundles: [{ bundle_id: bundle.item_id, version: bundle.version }] }, base_etag: '"99"' } });
  });
  await page.route("**/api/v1/workbenches/*/agent-config", async route => {
    if (route.request().method() !== "PUT") return route.fallback();
    writes++;
    expect(route.request().headers()["if-match"]).not.toBe('"99"');
    await route.fulfill({ status: 409, json: { code: "version_conflict", message: "Configuration changed. Reload before saving.", request_id: "fixture" } });
  });
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog");
  for (const name of ["Bundles", "Skills", "Tools", "Prompts"]) await expect(dialog.getByRole("region", { name, exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Review bundle" }).click();
  await expect(dialog.getByRole("region", { name: "Review bundle changes" })).toContainText("Add Evidence skill");
  expect(writes).toBe(0);
  await dialog.getByRole("button", { name: "Cancel bundle changes" }).click();
  await expect(dialog.getByLabel("Enable Evidence skill 1.0.0")).not.toBeChecked();
  await dialog.getByRole("button", { name: "Review bundle" }).click();
  await dialog.getByRole("button", { name: "Use bundle draft" }).click();
  await expect(dialog.getByLabel("Enable Evidence skill 1.0.0")).toBeChecked();
  expect(writes).toBe(0);
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("version_conflict");
  await expect(dialog.getByRole("button", { name: "Save configuration", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Reload Library", exact: true }).click();
  await expect(dialog.getByLabel("Enable Evidence skill 1.0.0")).not.toBeChecked();
});

for (const role of ["editor", "viewer"] as const) test(`${role} Library permissions`, async ({ page }) => {
  await fixture(page, role);
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Enable Evidence skill 1.0.0")).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Save configuration", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Review bundle" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Create skill", exact: true })).toHaveCount(role === "editor" ? 1 : 0);
  if (role === "editor") {
    await page.route("**/api/v1/workbenches/*/library/items", route => route.request().method() === "POST"
      ? route.fulfill({ status: 422, json: { code: "config_invalid", message: "Skill exceeds rendered byte cap", details: { problems: ["skills: body too large"] }, request_id: "fixture" } })
      : route.fallback());
    await dialog.getByRole("button", { name: "Create skill", exact: true }).click();
    const form = dialog.getByRole("form", { name: "Author Library item" });
    await form.getByLabel("Name", { exact: true }).fill("My evidence");
    await form.getByLabel("Description", { exact: true }).fill("Test description");
    await form.getByLabel("Skill body", { exact: true }).fill("Use evidence.");
    await form.getByRole("button", { name: "Publish item" }).click();
    await expect(form.getByRole("alert")).toContainText("config_invalid");
  }
});

test("snapshot config_invalid reasons appear beside the responsible item", async ({ page }) => {
  await fixture(page);
  await page.route("**/api/v1/workbenches/*/agent-config", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 422, json: { code: "config_invalid", message: "Invalid configuration", details: { problems: [`skills: ${skill.item_id} requires tools that aren't enabled`] }, request_id: "fixture" } })
    : route.fallback());
  await page.getByRole("button", { name: "Library", exact: true }).click();
  await page.getByLabel("Enable Evidence skill 1.0.0").check();
  await page.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(page.getByRole("article", { name: "Evidence skill 1.0.0" }).getByRole("alert")).toContainText("requires tools");
});

test("prompt picker uses saved message versions and fills repeated variables literally", async ({ page }) => {
  await fixture(page);
  await page.route("**/api/v1/workbenches/*/agent-config", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, snapshot: { ...data.snapshot, prompts: [{ prompt_id: prompt.item_id, version: prompt.version }] } } });
  });
  await page.getByRole("region", { name: "Threads", exact: true }).getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByLabel("Message", { exact: true }).fill("Existing draft");
  await page.getByRole("button", { name: "Insert prompt", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Message prompt", { exact: true }).selectOption(`${prompt.item_id}:${prompt.version}`);
  await expect(dialog.getByRole("button", { name: "Insert into message" })).toBeDisabled();
  await dialog.getByLabel("Variable sample", { exact: true }).fill("$& {{baseline}}");
  await dialog.getByLabel("Variable baseline", { exact: true }).fill("control");
  await dialog.getByRole("button", { name: "Insert into message" }).press("Enter");
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("Existing draft\nCompare $& {{baseline}} with control. Recheck $& {{baseline}}.");
  // HC-09: the dialog has no DialogTrigger; closing it puts focus back on its opener.
  await expect(page.getByRole("button", { name: "Insert prompt", exact: true })).toBeFocused();
});

test("Settings owns model preferences without duplicating Library, and Library search narrows items", async ({ page }) => {
  await fixture(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings.getByLabel("Model", { exact: true })).toBeVisible();
  await expect(settings.getByRole("checkbox")).toHaveCount(0);
  await settings.getByLabel("Instructions", { exact: true }).fill("Unsaved instruction");
  await expect(settings.getByRole("region", { name: "Library configuration" })).toHaveCount(0);
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(settings.getByLabel("Instructions", { exact: true })).toHaveValue("Unsaved instruction");
  await settings.getByRole("button", { name: "Discard changes", exact: true }).click();
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const library = page.getByRole("dialog", { name: "Library", exact: true });
  await expect(library.getByRole("article", { name: "Evidence skill 1.0.0", exact: true })).toBeVisible();
  await expect(library.getByLabel("Draft model", { exact: true })).toHaveCount(0);
  await library.getByRole("searchbox", { name: "Search Library" }).fill("Compare");
  await expect(library.getByRole("article")).toHaveCount(1);
  await expect(library.getByRole("article")).toContainText("Compare samples");
  await library.getByRole("searchbox", { name: "Search Library" }).fill("no such item");
  await expect(library.getByRole("status")).toHaveText("0 matching items");
});

for (const name of ["Settings", "Library"] as const) test(`${name} keeps its frame stable while loading and respects reduced motion`, async ({ page }, testInfo) => {
  await fixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/workbenches/*/agent-config", async route => {
    await pending;
    await route.fallback();
  });
  await page.getByRole("button", { name, exact: true }).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await expect(dialog.getByRole("status")).toHaveText(name === "Settings" ? "Loading settings…" : "Loading…");
  const before = await dialog.boundingBox();
  const style = await dialog.evaluate(el => ({ animation: getComputedStyle(el).animationName, transform: getComputedStyle(el).transform }));
  expect(style.animation).toBe("none");
  expect(style.transform).toBe("none");
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCSS("backdrop-filter", "none");
  release();
  if (name === "Settings") await expect(dialog.getByLabel("Model", { exact: true })).toBeVisible();
  else await expect(dialog.getByRole("article", { name: "Evidence skill 1.0.0", exact: true })).toBeVisible();
  const after = await dialog.boundingBox();
  expect(after).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath(`${name.toLowerCase()}.png`) });
  await page.setViewportSize({ width: 390, height: 720 });
  const compact = await dialog.boundingBox();
  expect(compact!.x).toBeGreaterThanOrEqual(0);
  expect(compact!.x + compact!.width).toBeLessThanOrEqual(390);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // HC-02: at 390 px the header action lives in the More actions menu, so focus returns there.
  await expect(page.getByRole("button", { name: "More actions", exact: true })).toBeFocused();
});
