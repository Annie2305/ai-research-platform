import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, openWorkbench, unique, workbenchIdOf } from "./helpers";

clearPreferencesEachTest();

const chat = (page: Page) => page.getByTestId("panel-chat");
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });
const thread = (page: Page, title: string) => page.getByRole("region", { name: "Chat threads", exact: true })
  .getByRole("button").filter({ has: page.getByText(title, { exact: true }) });

async function twoChats(page: Page) {
  await openWorkbench(page, "CoWoS-AP6");
  const sessions: { id: string; title: string }[] = [];
  for (const prefix of ["race-old", "race-new"]) {
    const response = await page.request.post("/api/v1/sessions", { data: { workbench_id: workbenchIdOf(page) } });
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    const title = unique(prefix);
    expect((await page.request.patch(`/api/v1/sessions/${id}`, { data: { title } })).ok()).toBeTruthy();
    sessions.push({ id, title });
  }
  await page.reload();
  await thread(page, sessions[0]!.title).click();
  await expect(chat(page).getByText(sessions[0]!.title, { exact: true })).toBeVisible();
  return sessions as [typeof sessions[number], typeof sessions[number]];
}

// Let the delivered response's promise handlers and React updates finish before checking their effects.
async function settle(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test("a delayed send response cannot clear another chat's draft or attach its run", async ({ page }) => {
  const [oldChat, newChat] = await twoChats(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let received!: () => void;
  const started = new Promise<void>((resolve) => { received = resolve; });
  const runId = unique("stale-send-run");
  const streams: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith(`/agent-runs/${runId}/events`)) streams.push(request.url()); });
  await page.route(`**/sessions/${oldChat.id}/messages`, async (route) => {
    received();
    await gate;
    await route.fulfill({ json: { id: runId, status: "queued" } });
  });
  await composer(page).fill(unique("old-message"));
  await composer(page).press("Enter");
  await started;
  await thread(page, newChat.title).click();
  await expect(chat(page).getByText(newChat.title, { exact: true })).toBeVisible();
  const draft = unique("keep-new-draft");
  await composer(page).fill(draft);
  const response = page.waitForResponse(`**/sessions/${oldChat.id}/messages`);
  release();
  await (await response).finished();
  await settle(page);
  await expect(composer(page)).toHaveValue(draft);
  await expect(chat(page).getByText(newChat.title, { exact: true })).toBeVisible();
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  expect(streams).toEqual([]);
  // HC-04: the delivered send cleared only its own chat's draft.
  await thread(page, oldChat.title).click();
  await expect(chat(page).getByText(oldChat.title, { exact: true })).toBeVisible();
  await expect(composer(page)).toHaveValue("");
  await thread(page, newChat.title).click();
  await expect(composer(page)).toHaveValue(draft);
});

test("a delayed send clears its chat's draft after the reader returns, unless they edited it", async ({ page }) => {
  const [oldChat, newChat] = await twoChats(page);
  const gates: (() => void)[] = [];
  await page.route(`**/sessions/${oldChat.id}/messages`, async (route) => {
    await new Promise<void>((resolve) => gates.push(resolve));
    await route.fulfill({ json: { id: unique("returned-send-run"), status: "queued" } });
  });
  const open = async (title: string) => {
    await thread(page, title).click();
    await expect(chat(page).getByText(title, { exact: true })).toBeVisible();
  };

  // Unedited: leave, come back while pending; the response clears the restored draft.
  const sent = unique("sent-message");
  await composer(page).fill(sent);
  await composer(page).press("Enter");
  await expect.poll(() => gates.length).toBe(1);
  await open(newChat.title);
  await open(oldChat.title);
  await expect(composer(page)).toHaveValue(sent);
  let response = page.waitForResponse(`**/sessions/${oldChat.id}/messages`);
  gates[0]!();
  await (await response).finished();
  await settle(page);
  await expect(composer(page)).toHaveValue("");

  // Edited while pending: the newer text is kept.
  await composer(page).fill(unique("second-message"));
  await composer(page).press("Enter");
  await expect.poll(() => gates.length).toBe(2);
  const edited = unique("edited-meanwhile");
  await composer(page).fill(edited);
  response = page.waitForResponse(`**/sessions/${oldChat.id}/messages`);
  gates[1]!();
  await (await response).finished();
  await settle(page);
  await expect(composer(page)).toHaveValue(edited);
});

test("cursor-expiry resync stops polling when another chat opens", async ({ page }) => {
  await page.clock.install();
  const [oldChat, newChat] = await twoChats(page);
  const runId = unique("stale-resync-run");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let received!: () => void;
  const started = new Promise<void>((resolve) => { received = resolve; });
  let polls = 0;
  await page.route(`**/sessions/${oldChat.id}/messages`, (route) => route.fulfill({ json: { id: runId, status: "running" } }));
  await page.route(`**/agent-runs/${runId}/events`, (route) => route.fulfill({
    contentType: "text/event-stream",
    body: 'data: {"type":"cursor_expired","data":{}}\n\n',
  }));
  await page.route(`**/agent-runs/${runId}`, async (route) => {
    polls += 1;
    received();
    await gate;
    await route.fulfill({ json: { id: runId, status: polls === 1 ? "running" : "succeeded" } });
  });
  await composer(page).fill(unique("expire-message"));
  await composer(page).press("Enter");
  await started;
  await expect(chat(page).getByTestId("live-state")).toHaveText("Reconnected. Loading the saved conversation…");
  await thread(page, newChat.title).click();
  await expect(chat(page).getByText(newChat.title, { exact: true })).toBeVisible();
  const response = page.waitForResponse(`**/agent-runs/${runId}`);
  release();
  await (await response).finished();
  await settle(page);
  await page.clock.runFor(1000);
  await settle(page);
  expect(polls).toBe(1);
  await expect(chat(page).getByText(newChat.title, { exact: true })).toBeVisible();
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  await expect(chat(page).getByTestId("entry-user")).toHaveCount(0);
});
