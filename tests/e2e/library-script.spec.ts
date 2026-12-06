import { expect, test, type Page } from "@playwright/test";
import { openWorkbench } from "./helpers";

/**
 * Ticket 36 on the mock backend (the mock API has no Library, so its routes are fixtures here, as in library.spec.ts):
 * the Library UI creates, versions and forks a script tool, sending the code, the input schema with its file parameter
 * and the timeout; the author form keeps its draft across Close form (HC-03). The real API is covered by
 * library-ui-real.spec.ts.
 */

const common = { scope: "workbench", owner_workbench_id: "fixture-wb", status: "approved", forked_from: null, required_permission: "file.write", output_schema: {}, kind: "tool", tool_kind: "script" };
const CODE = 'import json\nargs = json.load(open("/input/.platform/args.json"))\nprint(open("/input/data").read()[:80])\n';
const SCHEMA = { type: "object", additionalProperties: false, required: ["data"], properties: { data: { type: "string", "x-platform-file": true } } };

async function fixture(page: Page) {
  const items: Record<string, unknown>[] = [];
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const asItem = (itemId: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...common, ...body, item_id: itemId, tool_id: itemId, code_sha256: "a".repeat(64), created_at: new Date().toISOString(), ...extra });
  await page.route("**/api/v1/workbenches/*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), my_role: "editor" } });
  });
  await page.route("**/api/v1/workbenches/*/library/items", async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { items } });
    const body = route.request().postDataJSON();
    posts.push({ url: route.request().url(), body });
    const created = asItem("wt_script_fixture", body);
    items.push(created);
    await route.fulfill({ status: 201, json: created });
  });
  await page.route("**/api/v1/library/items/*/versions", async route => {
    const body = route.request().postDataJSON();
    posts.push({ url: route.request().url(), body });
    const itemId = new URL(route.request().url()).pathname.split("/")[5]!;
    const created = asItem(itemId, body, itemId === "wt_script_fork" ? { forked_from: { item_id: "wt_script_fixture", version: "1.0.1" } } : {});
    items.push(created);
    await route.fulfill({ status: 201, json: created });
  });
  await page.route("**/api/v1/workbenches/*/library/items/*/fork", async route => {
    const body = route.request().postDataJSON();
    posts.push({ url: route.request().url(), body });
    const source = items.find(i => i.item_id === "wt_script_fixture" && i.version === body.version)!;
    const fork = { ...source, item_id: "wt_script_fork", tool_id: "wt_script_fork", version: "1.0.0", forked_from: { item_id: "wt_script_fixture", version: body.version } };
    items.push(fork);
    await route.fulfill({ status: 201, json: fork });
  });
  await page.route("**/api/v1/workbenches/*/agent-config/bundle-updates", route => route.fulfill({ json: { items: [] } }));
  await openWorkbench(page, "CoWoS-AP6");
  return { posts };
}

test("Library creates, versions and forks a script tool; its form keeps a draft", async ({ page }) => {
  const { posts } = await fixture(page);
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Create script tool", exact: true }).click();
  const form = dialog.getByRole("form", { name: "Author Library item" });
  await expect(form.getByRole("heading", { name: /^Create script tool/ })).toBeVisible();
  // A starting template: code reading args.json and a schema with one file parameter.
  await expect(form.getByLabel("Python code", { exact: true })).toHaveValue(/\/input\/\.platform\/args\.json/);
  await expect(form.getByLabel("Input schema (JSON)", { exact: true })).toHaveValue(/"x-platform-file": true/);
  await form.getByLabel("Name", { exact: true }).fill("peek_data");
  await form.getByLabel("Description", { exact: true }).fill("Shows the start of a file");
  await form.getByLabel("Python code", { exact: true }).fill(CODE);
  // Close form keeps the draft; the same action brings it back.
  await form.getByRole("button", { name: "Close form", exact: true }).click();
  await expect(form).toHaveCount(0);
  await dialog.getByRole("button", { name: "Create script tool", exact: true }).click();
  await expect(form.getByLabel("Python code", { exact: true })).toHaveValue(CODE);
  await expect(form.getByRole("heading", { name: /Unsaved draft/ })).toBeVisible();
  // Invalid JSON and a bad timeout are caught before anything is sent.
  await form.getByLabel("Input schema (JSON)", { exact: true }).fill("{");
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText("Input schema must be valid JSON.");
  await form.getByLabel("Input schema (JSON)", { exact: true }).fill(JSON.stringify(SCHEMA));
  await form.getByLabel("Timeout in seconds", { exact: true }).fill("ten");
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText("Timeout must be a whole number of seconds.");
  expect(posts).toEqual([]);
  await form.getByLabel("Timeout in seconds", { exact: true }).fill("45");
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  const original = dialog.getByRole("article", { name: "peek_data 1.0.0", exact: true });
  await expect(original).toContainText("Workbench · approved · Disabled · script");
  expect(posts[0]!.body).toEqual({ kind: "tool", tool_kind: "script", name: "peek_data", description: "Shows the start of a file", version: "1.0.0", code_text: CODE, input_schema: SCHEMA, timeout_s: 45 });

  // New version: the form starts from the published version's code, schema and timeout.
  await original.getByRole("button", { name: "New version", exact: true }).click();
  await expect(form.getByLabel("Version", { exact: true })).toHaveValue("1.0.1");
  await expect(form.getByLabel("Python code", { exact: true })).toHaveValue(CODE);
  await expect(form.getByLabel("Timeout in seconds", { exact: true })).toHaveValue("45");
  await form.getByLabel("Python code", { exact: true }).fill(`${CODE}print("v2")\n`);
  await form.getByLabel("Timeout in seconds", { exact: true }).fill("");
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  const revision = dialog.getByRole("article", { name: "peek_data 1.0.1", exact: true });
  await expect(revision).toBeVisible();
  expect(posts[1]!.url).toMatch(/\/api\/v1\/library\/items\/wt_script_fixture\/versions$/);
  expect(posts[1]!.body).toEqual({ kind: "tool", tool_kind: "script", name: "peek_data", description: "Shows the start of a file", version: "1.0.1", code_text: `${CODE}print("v2")\n`, input_schema: SCHEMA });

  // Fork: a new workbench item, then its own next version from the author form.
  await revision.getByRole("button", { name: "Fork", exact: true }).click();
  await expect(form.getByLabel("Python code", { exact: true })).toHaveValue(`${CODE}print("v2")\n`);
  await form.getByLabel("Name", { exact: true }).fill("peek_data_fork");
  await form.getByRole("button", { name: "Publish item", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Published peek_data_fork · 1.0.1");
  expect(posts[2]).toMatchObject({ url: expect.stringMatching(/\/library\/items\/wt_script_fixture\/fork$/), body: { version: "1.0.1" } });
  expect(posts[3]).toMatchObject({ url: expect.stringMatching(/\/library\/items\/wt_script_fork\/versions$/), body: { tool_kind: "script", name: "peek_data_fork", version: "1.0.1", code_text: `${CODE}print("v2")\n` } });
  await expect(dialog.getByRole("article", { name: "peek_data_fork 1.0.1", exact: true })).toContainText("Forked from wt_script_fixture · 1.0.1");
});
