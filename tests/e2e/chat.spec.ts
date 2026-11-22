import { expect, test, type Page, type Request } from "@playwright/test";
import { clearPreferencesEachTest, openWorkbench } from "./helpers";

/**
 * Ticket 05: Mock Chat (PR-3.1 to PR-3.8). The mock runs a scripted agent; `/drop` and `/expire` in a message
 * make it drop the stream mid-run (and expire the cursors), to exercise resume.
 */

clearPreferencesEachTest();

const threads = (page: Page) => page.getByRole("region", { name: "Threads" });
const chat = (page: Page) => page.getByTestId("panel-chat");
const conversation = (page: Page) => chat(page).getByRole("log", { name: "Conversation" });
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });
const FINAL_TEXT = /The workbench has data, figures, notes and reports folders\./;

async function newChat(page: Page) {
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await expect(composer(page)).toBeVisible();
}

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
}

/** Waits for the run to end and the committed transcript to show the final reply. */
async function expectFinished(page: Page) {
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0, { timeout: 15_000 });
  await expect(conversation(page).getByTestId("entry-assistant").last()).toContainText(FINAL_TEXT);
}

test("reopens a past session with its full transcript, including an interrupted turn", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: /^Viscosity trend check/ }).click();
  const log = conversation(page);
  await expect(log.getByTestId("entry-user").first()).toContainText("Does viscosity drop with temperature in sample.csv?");
  const tool = log.getByTestId("tool-card").first();
  await expect(tool).toContainText("read_file");
  await expect(tool).toContainText("Done");
  await expect(tool).toContainText("5 rows");
  await expect(log.getByTestId("entry-assistant").nth(1)).toContainText("Viscosity falls from 0.42 to 0.26");
  await expect(log.getByTestId("entry-assistant").last()).toContainText("(Interrupted reply)");
  await expect(log.getByTestId("entry-interruption")).toContainText("the platform restarted");
  await expect(chat(page).getByTestId("context-usage")).toHaveText("412 of 8,000 tokens");
});

test("streams a reply with tool status, then shows it in the transcript and the thread list", async ({ page }) => {
  await newChat(page);
  await send(page, "What is in this workbench?");
  await expect(conversation(page).getByTestId("entry-user").last()).toHaveText(/What is in this workbench\?/);

  const live = chat(page).getByTestId("live-run");
  await expect(live.getByTestId("live-text").first()).toContainText("I'll check what's in this workbench first.");
  await expect(live.getByTestId("tool-card")).toContainText("list_files");
  await expectFinished(page);
  await expect(conversation(page).getByTestId("tool-card").last()).toContainText("Done");
  await expect(threads(page).getByRole("button", { name: /^What is in this workbench\?/ })).toBeVisible();
  await expect(chat(page).getByTestId("context-usage")).toHaveText(/^\d+ of 8,000 tokens$/);
});

test("cancels a running reply; the run ends as cancelled with an interruption note", async ({ page }) => {
  await newChat(page);
  await send(page, "Summarise everything");
  await expect(chat(page).getByTestId("live-run")).toBeVisible();
  await chat(page).getByRole("button", { name: "Cancel" }).click();
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
  await expect(conversation(page).getByTestId("entry-interruption").last()).toContainText("You cancelled this run.");
  // The session accepts a new message afterwards.
  await send(page, "Try again");
  await expectFinished(page);
});

test("resumes from the last event cursor after the connection drops", async ({ page }) => {
  const streams: Request[] = [];
  page.on("request", (r) => /\/agent-runs\/[^/]+\/events/.test(r.url()) && streams.push(r));
  await newChat(page);
  await send(page, "Check the folders /drop");
  await expectFinished(page);

  expect(streams.length).toBeGreaterThanOrEqual(2);
  const lastEventId = (await streams[1]!.allHeaders())["last-event-id"];
  expect(Number(lastEventId)).toBeGreaterThan(0);
  // Resuming from the cursor means no replayed deltas: the reply appears exactly once.
  const text = await conversation(page).getByTestId("entry-assistant").last().innerText();
  expect(text.match(/The workbench has data/g)).toHaveLength(1);
});

test("falls back to the saved transcript when the cursor has expired", async ({ page }) => {
  await newChat(page);
  await send(page, "Check the folders /expire");
  await expect(chat(page).getByTestId("live-state")).toHaveText("Reconnected. Loading the saved conversation…");
  await expectFinished(page);
});

test("shows run_active when sending while a reply is running", async ({ page }) => {
  await newChat(page);
  await send(page, "First question");
  await expect(chat(page).getByTestId("live-run")).toBeVisible();
  await send(page, "Second question");
  await expect(chat(page).getByRole("alert")).toHaveText("The agent is still replying. Wait for it to finish, or cancel the run, then send again.");
  await expect(composer(page)).toHaveValue("Second question"); // nothing is lost
  await expectFinished(page);
});

test("shows context_exceeded for a message too large for the context window", async ({ page }) => {
  await newChat(page);
  await composer(page).fill("x".repeat(40_000));
  await chat(page).getByRole("button", { name: "Send" }).click();
  await expect(chat(page).getByRole("alert")).toHaveText("This message doesn't fit in the model's context window (8,000 tokens). Shorten it or start a new chat.");
  await expect(conversation(page).getByTestId("entry-user")).toHaveCount(0);
});

test("a viewer has no composer and can't start a chat (PR-1.4)", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await expect(threads(page)).toContainText("Viewers can read this workbench's files but can't chat with the agent here.");
  await expect(threads(page).getByRole("button", { name: "New chat", exact: true })).toHaveCount(0);
  await expect(chat(page).getByRole("button", { name: "New chat", exact: true })).toHaveCount(0);
  await expect(chat(page).getByRole("textbox", { name: "Message" })).toHaveCount(0);
});

test("renames and deletes a chat thread from its right-click menu", async ({ page }) => {
  await newChat(page);
  await send(page, "Rename me later");
  await expectFinished(page);
  const thread = threads(page).getByRole("button", { name: /^Rename me later/ });

  await thread.click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: /^Rename…/ }).click();
  await page.getByLabel("Chat name", { exact: true }).fill("Underfill flow questions");
  await page.getByRole("button", { name: "Rename" }).click();
  const renamed = threads(page).getByRole("button", { name: /^Underfill flow questions/ });
  await expect(renamed).toBeVisible();
  await expect(chat(page).getByText("Underfill flow questions", { exact: true })).toBeVisible(); // the open chat's header

  await renamed.focus();
  await page.keyboard.press("Delete");
  const confirm = page.getByRole("dialog", { name: "Delete chat?" });
  await expect(confirm).toContainText("the run history is kept for traceability");
  await confirm.getByRole("button", { name: "Delete chat" }).click();
  await expect(renamed).toHaveCount(0);
  await expect(chat(page)).toContainText("No chat open");
});

test("won't delete a chat while the agent is replying", async ({ page }) => {
  await newChat(page);
  await send(page, "Long question");
  await expect(chat(page).getByTestId("live-run")).toBeVisible();
  await threads(page).getByRole("button", { name: /^Long question/ }).click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: /^Delete…/ }).click();
  await page.getByRole("button", { name: "Delete chat" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("The agent is still replying in this chat. Cancel the reply first, then delete the chat.");
});
