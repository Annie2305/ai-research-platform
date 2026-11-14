import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, openWorkbench, unique, workbenchIdOf } from "./helpers";

/**
 * HC-04: an unsent chat message is an in-memory draft per workbench and session. Switching chats or workbenches keeps it,
 * only a successful send of that session's text clears it, and deleting the session removes it. Delayed-send races are in
 * chat-races.spec.ts.
 */

clearPreferencesEachTest();

const threads = (page: Page) => page.getByRole("region", { name: "Chat threads", exact: true });
const chat = (page: Page) => page.getByTestId("panel-chat");
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });
const thread = (page: Page, title: string) => threads(page).getByRole("button").filter({ has: page.getByText(title, { exact: true }) });

/** Creates titled chats in the open workbench through the API; reload (or switch in place) to list them. */
async function createChats(page: Page, workbenchId: string, ...prefixes: string[]) {
  const titles: string[] = [];
  for (const prefix of prefixes) {
    const response = await page.request.post("/api/v1/sessions", { data: { workbench_id: workbenchId } });
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    const title = unique(prefix);
    expect((await page.request.patch(`/api/v1/sessions/${id}`, { data: { title } })).ok()).toBeTruthy();
    titles.push(title);
  }
  return titles;
}

async function openChat(page: Page, title: string) {
  await thread(page, title).click();
  await expect(chat(page).getByText(title, { exact: true })).toBeVisible();
}

/** Switches in place (no reload, unlike openWorkbench), so in-memory drafts would still be there. */
async function switchWorkbench(page: Page, name: string) {
  await page.getByRole("button", { name: /^Workbench: / }).click();
  await page.getByRole("menuitem").filter({ hasText: new RegExp(`^${name}`) }).click();
  await expect(page.getByRole("button", { name: `Workbench: ${name}` })).toBeVisible();
}

test("switching chats keeps each chat's own draft, and a reload clears them", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [first, second] = await createChats(page, workbenchIdOf(page), "draft-a", "draft-b");
  await page.reload();
  const firstDraft = unique("first draft");
  const secondDraft = unique("second draft");

  await openChat(page, first!);
  await composer(page).fill(firstDraft);
  await openChat(page, second!);
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill(secondDraft);

  await openChat(page, first!);
  await expect(composer(page)).toHaveValue(firstDraft);
  await openChat(page, second!);
  await expect(composer(page)).toHaveValue(secondDraft);

  await page.reload();
  await openChat(page, first!);
  await expect(composer(page)).toHaveValue("");
});

test("creating another chat keeps the previous draft and starts empty", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [original] = await createChats(page, workbenchIdOf(page), "draft-original");
  await page.reload();
  const draft = unique("keep me");

  await openChat(page, original!);
  await composer(page).fill(draft);
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await expect(chat(page).getByText(original!, { exact: true })).toHaveCount(0);
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill(unique("new chat draft"));

  await openChat(page, original!);
  await expect(composer(page)).toHaveValue(draft);
});

test("drafts stay with their workbench across workbench navigation", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const otherName = unique("Draft bench");
  const created = await page.request.post("/api/v1/workbenches", { data: { name: otherName } });
  expect(created.status()).toBe(201);
  const other = await created.json();
  const [here] = await createChats(page, workbenchIdOf(page), "draft-here");
  const [there] = await createChats(page, other.id, "draft-there");
  await page.reload();
  const hereDraft = unique("here draft");
  const thereDraft = unique("there draft");

  await openChat(page, here!);
  await composer(page).fill(hereDraft);
  await switchWorkbench(page, otherName);
  await expect(chat(page)).toContainText("No chat open");
  await openChat(page, there!);
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill(thereDraft);

  await switchWorkbench(page, "CoWoS-AP6");
  await openChat(page, here!);
  await expect(composer(page)).toHaveValue(hereDraft);
  await switchWorkbench(page, otherName);
  await openChat(page, there!);
  await expect(composer(page)).toHaveValue(thereDraft);
});

test("a failed send keeps the draft; a successful send clears only that chat's draft", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [failing, other] = await createChats(page, workbenchIdOf(page), "draft-fail", "draft-other");
  await page.reload();
  const otherDraft = unique("untouched");
  await openChat(page, other!);
  await composer(page).fill(otherDraft);

  await openChat(page, failing!);
  const message = unique("retry me");
  let fail = true;
  await page.route("**/sessions/*/messages", (route) => fail
    ? route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Service unavailable" } } })
    : route.fallback());
  await composer(page).fill(message);
  await composer(page).press("Enter");
  await expect(chat(page).getByRole("alert")).toBeVisible();
  await expect(composer(page)).toHaveValue(message);
  await openChat(page, other!);
  await openChat(page, failing!);
  await expect(composer(page)).toHaveValue(message);

  fail = false;
  await composer(page).press("Enter");
  await expect(chat(page).getByTestId("entry-user").filter({ hasText: message })).toBeVisible();
  await expect(composer(page)).toHaveValue("");
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0, { timeout: 15_000 });
  await openChat(page, other!);
  await expect(composer(page)).toHaveValue(otherDraft);
  await openChat(page, failing!);
  await expect(composer(page)).toHaveValue("");
});

test("deleting a chat removes its draft and keeps the others", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [doomed, kept] = await createChats(page, workbenchIdOf(page), "draft-doomed", "draft-kept");
  await page.reload();
  const keptDraft = unique("kept draft");
  await openChat(page, kept!);
  await composer(page).fill(keptDraft);
  await openChat(page, doomed!);
  await composer(page).fill(unique("doomed draft"));

  // The server acknowledges the delete but keeps the session, so the same chat can be reopened to show its draft is gone.
  await page.route("**/api/v1/sessions/*", (route) => route.request().method() === "DELETE" ? route.fulfill({ status: 204 }) : route.fallback());
  await thread(page, doomed!).click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: /^Delete…/ }).click();
  await page.getByRole("dialog", { name: "Delete chat?" }).getByRole("button", { name: "Delete chat" }).click();
  await expect(chat(page)).toContainText("No chat open");

  await openChat(page, doomed!);
  await expect(composer(page)).toHaveValue("");
  await openChat(page, kept!);
  await expect(composer(page)).toHaveValue(keptDraft);
});
