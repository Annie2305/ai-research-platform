import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, openWorkbench, unique } from "./helpers";
import { createPool } from "../../apps/api/src/db/pool";

/**
 * Ticket 10 (AC-03) against the real backend only (playwright.real-backend.config.ts): web → API (PostgreSQL) →
 * BullMQ → agent-worker running pi-agent-core with the scripted development model and the mock tool → Redis Stream
 * → SSE → browser. The mock-based suite ignores this file.
 */

clearPreferencesEachTest();

const threads = (page: Page) => page.getByRole("region", { name: "Chat threads" });
const chat = (page: Page) => page.getByTestId("panel-chat");
const conversation = (page: Page) => chat(page).getByRole("log", { name: "Conversation" });
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
}

async function expectFinished(page: Page, finalText: RegExp) {
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0, { timeout: 20_000 });
  await expect(conversation(page).getByTestId("entry-assistant").last()).toContainText(finalText);
}

test("streams tokens and a tool event, survives a reload, and continues the session", async ({ page }) => {
  const first = unique("Viscosity question");
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await send(page, first);
  await expect(conversation(page).getByTestId("entry-user").last()).toHaveText(new RegExp(`${first}$`));

  // Tokens arrive over SSE while the run is live, followed by the mock tool's event.
  const live = chat(page).getByTestId("live-run");
  await expect(live.getByTestId("live-text").first()).toContainText("Let me look that up with the mock tool.");
  await expect(live.getByTestId("tool-card")).toContainText("mock_lookup");
  await expectFinished(page, /The mock tool answered: .*3 mock notes/);
  const tool = conversation(page).getByTestId("tool-card").last();
  await expect(tool).toContainText("mock_lookup");
  await expect(tool).toContainText("Done");
  await expect(chat(page).getByTestId("context-usage")).toHaveText(/^[\d,]+ of 200,000 tokens$/);

  // Reload: the session reopens from the persisted transcript.
  await page.reload();
  await threads(page).getByRole("button", { name: new RegExp(`^${first}`) }).click();
  await expect(conversation(page).getByTestId("entry-user")).toHaveText([new RegExp(`${first}$`)]);
  await expect(conversation(page).getByTestId("tool-card")).toContainText("Done");
  await expect(conversation(page).getByTestId("entry-assistant").last()).toContainText("This is the first message in this chat.");

  // Continue it: the model sees the earlier turn.
  await send(page, "And the follow-up?");
  await expectFinished(page, new RegExp(`This is message 2 in this chat; your first message was "${first}"`));
  await expect(conversation(page).getByTestId("entry-user")).toHaveText([new RegExp(`${first}$`), /And the follow-up\?$/]);
  await expect(conversation(page).getByTestId("tool-card")).toHaveCount(2);
});

test("leaving the page mid-run doesn't cancel the run; reopening shows it finished", async ({ page }) => {
  const text = unique("Leave mid-run");
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await send(page, text);
  await expect(chat(page).getByTestId("live-run").getByTestId("live-text").first()).toBeVisible();

  await page.goto("about:blank"); // closes the EventSource mid-run
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: new RegExp(`^${text}`) }).click();
  // Either still running (the panel reattaches to the stream) or already done; both end with the full reply.
  await expectFinished(page, /The mock tool answered: .*3 mock notes/);
  await expect(conversation(page).getByTestId("entry-interruption")).toHaveCount(0);
});

test("cancels a real run, reloads the repaired transcript, and continues the chat", async ({ page }) => {
  const text = unique("Cancel this response");
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await send(page, text);
  await expect(chat(page).getByTestId("live-run").getByTestId("live-text").first()).toBeVisible();
  const cancelled = page.waitForResponse((r) => /\/agent-runs\/[^/]+\/cancel$/.test(r.url()) && r.request().method() === "POST");
  await chat(page).getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await cancelled).status()).toBe(202);
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0, { timeout: 10_000 });
  await expect(conversation(page).getByTestId("entry-interruption")).toHaveCount(1);

  await page.reload();
  await threads(page).getByRole("button", { name: new RegExp(`^${text}`) }).click();
  await expect(conversation(page).getByTestId("entry-interruption")).toHaveCount(1);
  await send(page, "Continue after cancellation.");
  await expectFinished(page, /The mock tool answered:/);
  await expect(conversation(page).getByTestId("entry-user")).toHaveCount(2);
  await expect(conversation(page).getByTestId("entry-interruption")).toHaveCount(1);
});

test("shows near-full context, rejects a message without a run, and permits a new chat", async ({ page }) => {
  const title = unique("Context limit");
  await openWorkbench(page, "CoWoS-AP6");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  const admitted = page.waitForResponse((r) => /\/sessions\/[^/]+\/messages$/.test(r.url()) && r.request().method() === "POST");
  await send(page, title);
  const run = await (await admitted).json() as { id: string; session_id: string };
  await expectFinished(page, /The mock tool answered:/);

  // Seed the last measured usage near the window in this disposable E2E database.
  // The rejection itself goes through the real UI, proxy and API; no route is mocked.
  const pool = createPool(process.env.E2E_DATABASE_URL!);
  try {
    await pool.query("UPDATE agent_runs SET usage = usage || '{\"last_input_tokens\":199000}'::jsonb WHERE id = $1", [run.id]);
    await page.reload();
    await threads(page).getByRole("button", { name: new RegExp(`^${title}`) }).click();
    await expect(chat(page).getByTestId("context-usage")).toHaveText("199,000 of 200,000 tokens");
    const rejected = page.waitForResponse((r) => r.url().endsWith(`/sessions/${run.session_id}/messages`) && r.request().method() === "POST");
    await send(page, "This should not be admitted.");
    const response = await rejected;
    expect(response.status()).toBe(409);
    expect((await response.json()).code).toBe("context_exceeded");
    await expect(chat(page).getByRole("alert")).toContainText("Shorten it or start a new chat.");
    await expect(composer(page)).toHaveValue("This should not be admitted.");
    await expect(conversation(page).getByTestId("entry-user")).toHaveCount(1);
    await expect(chat(page).getByTestId("live-run")).toHaveCount(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM agent_runs WHERE session_id = $1", [run.session_id])).rows[0].n).toBe(1);
  } finally {
    await pool.end();
  }

  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  // Wait for the new session to load; switching sessions resets the composer, which would wipe an early fill.
  await expect(conversation(page)).toContainText("No messages yet.");
  await expect(composer(page)).toHaveValue("");
  await send(page, "A fresh session still works.");
  await expectFinished(page, /The mock tool answered:/);
});
