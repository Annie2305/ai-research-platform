import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, item, openFile, unique, contentOrigin, escapeRegExp } from "./helpers";

/**
 * Ticket 06: the Phase 1 demo path. One researcher session through every primary UI workflow against the mocks:
 * switch workbench, browse and upload, open, edit and save a file, preview a figure, chat with the mock agent.
 */

clearPreferencesEachTest();

const activePanel = (page: Page) => page.getByTestId("panel-viewer").getByRole("tabpanel").and(page.locator(":not([hidden])"));

test("Phase 1 demo: switch, browse, upload, edit and save, preview, chat", async ({ page }) => {
  test.slow();

  // 1. Open the platform and switch workbenches.
  await page.goto("/");
  const switcher = page.getByRole("button", { name: /^Workbench: / });
  await switcher.click();
  await page.getByRole("menuitem").filter({ hasText: /^Shared Methods/ }).click();
  await expect(page.getByRole("button", { name: "Workbench: Shared Methods" })).toBeVisible();
  await expect(page.getByTestId("current-role")).toHaveText("viewer");
  await page.getByRole("button", { name: "Workbench: Shared Methods" }).click();
  await page.getByRole("menuitem").filter({ hasText: /^CoWoS-AP6/ }).click();
  await expect(page.getByRole("button", { name: "Workbench: CoWoS-AP6" })).toBeVisible();

  // 2. Browse the tree and upload a CSV into /data.
  await item(page, "data").click();
  await expect(item(page, "sample.csv")).toBeVisible();
  const name = `${unique("demo")}.csv`;
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await (await chooser).setFiles({ name, mimeType: "text/csv", buffer: Buffer.from("sample_id,flow_time_s\nD-1,30.5\nD-2,27.0\n") });
  await expect(item(page, name)).toContainText(/v1$/);

  // 3. Open it, edit a cell and save a new version.
  await item(page, name).dblclick();
  const panel = activePanel(page);
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.getByRole("textbox", { name: "Row 2, flow_time_s" }).fill("26.4");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByTestId("version-info")).toHaveText(/^v2, /);
  await expect(item(page, name)).toContainText(/v2$/);

  // 4. Preview a figure from the isolated content origin.
  await openFile(page, "/figures/chart.png");
  await expect(activePanel(page).getByTestId("image-preview")).toHaveAttribute("src", new RegExp(`^${escapeRegExp(contentOrigin)}/p/`));
  await expect(page.getByRole("tab")).toHaveCount(2);

  // 5. Chat with the mock agent and watch the reply stream in.
  await page.getByRole("region", { name: "Threads" }).getByRole("button", { name: "New chat", exact: true }).click();
  const chat = page.getByTestId("panel-chat");
  const composer = chat.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("What is in this workbench?");
  await composer.press("Enter");
  await expect(chat.getByTestId("live-run")).toBeVisible();
  await expect(chat.getByTestId("live-run")).toHaveCount(0, { timeout: 15_000 });
  await expect(chat.getByRole("log", { name: "Conversation" }).getByTestId("entry-assistant").last()).toContainText("The workbench has data, figures, notes and reports folders.");
});
