import { expect, test, type Locator, type Page, type Request, type Route } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, openFile, openWorkbench, unique, workbenchIdOf } from "./helpers";

/**
 * MVP 43: file references in the chat composer. `@` picks an existing workbench file; desktop files dropped on the
 * composer (synthetic DataTransfer files) or chosen with "Attach files…" upload create-only to /uploads. Runs on the mock
 * and the real backend: failures the backend can't produce on demand are injected per request in the browser. The
 * agent-reading test enables `read_file` in the workbench's configuration on both backends (the scripted agent reads a
 * message's first attachment only then, as the real worker does) and restores the configuration afterwards.
 */

clearPreferencesEachTest();

const FILES_ROUTE = "**/api/v1/workbenches/*/files";
const threads = (page: Page) => page.getByRole("region", { name: "Threads", exact: true });
const chat = (page: Page) => page.getByTestId("panel-chat");
const conversation = (page: Page) => chat(page).getByRole("log", { name: "Conversation" });
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });
const form = (page: Page) => chat(page).getByRole("form", { name: "Message composer", exact: true });
const chips = (page: Page) => chat(page).getByRole("list", { name: "Referenced files", exact: true }).getByRole("listitem");
const chip = (page: Page, name: string, folder: string) => chips(page).filter({ hasText: new RegExp(`^${esc(name)} in ${esc(folder)}`) });
const options = (page: Page) => chat(page).getByRole("listbox", { name: "Files to reference", exact: true }).getByRole("option");
const send = (page: Page) => chat(page).getByRole("button", { name: "Send", exact: true });
const status = (page: Page) => page.getByRole("status", { name: "Attachment upload status", exact: true });
/** Test folders live under /uploads, so this spec adds one top-level folder to the shared CoWoS-AP6 tree. */
const nested = (prefix: string) => `uploads/${unique(prefix)}`;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Starts a chat from Threads and returns its session ID. */
async function newChat(page: Page): Promise<string> {
  const created = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/sessions");
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  const { id } = (await (await created).json()) as { id: string };
  await expect(composer(page)).toBeVisible();
  return id;
}

/** Creates a titled chat through the API (reload to list it). */
async function titledChat(page: Page, prefix: string): Promise<string> {
  const res = await page.request.post("/api/v1/sessions", { data: { workbench_id: workbenchIdOf(page) } });
  expect(res.status()).toBe(201);
  const title = unique(prefix);
  expect((await page.request.patch(`/api/v1/sessions/${(await res.json()).id}`, { data: { title } })).ok()).toBeTruthy();
  return title;
}
const thread = (page: Page, title: string) => threads(page).getByRole("button").filter({ has: page.getByText(title, { exact: true }) });

/** Drops synthetic desktop files on `target` the way a browser does: dragenter, dragover, drop with a DataTransfer. */
async function dropFiles(page: Page, target: Locator, files: { name: string; text: string }[]) {
  const data = await page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([f.text], f.name, { type: "text/plain" }));
    return dt;
  }, files);
  for (const type of ["dragenter", "dragover", "drop"]) await target.dispatchEvent(type, { dataTransfer: data });
}

/** Types `@query` at the end of the draft and waits for the list. */
async function mention(page: Page, query: string) {
  await composer(page).press("End");
  await composer(page).pressSequentially(` @${query}`);
  await expect(options(page).first()).toBeVisible();
}

const uploadedPath = (request: Request) => /name="path"\r\n\r\n([^\r]*)\r\n/.exec(request.postDataBuffer()?.toString("latin1") ?? "")?.[1];
const messagePosts = (page: Page) => {
  const bodies: { text: string; file_refs?: { version_id: string }[] }[] = [];
  page.on("request", (r) => r.method() === "POST" && /\/sessions\/[^/]+\/messages$/.test(r.url()) && bodies.push(r.postDataJSON()));
  return bodies;
};

/**
 * Adds `read_file` to the open workbench's agent configuration (both backends: the scripted agent reads a message's
 * attachment only when its snapshot enables it). Returns a function that puts the previous tools back.
 */
async function enableReadFile(page: Page): Promise<() => Promise<void>> {
  const id = workbenchIdOf(page);
  const tools = (await (await page.request.get("/api/v1/catalog/tools")).json()) as { tool_id: string; version: string }[];
  const read = tools.find((t) => t.tool_id === "read_file");
  expect(read, "the catalogue offers read_file").toBeTruthy();
  const pick = <T extends Record<string, unknown>>(list: T[] | undefined, keys: string[]) => (list ?? []).map((x) => Object.fromEntries(keys.map((k) => [k, x[k]])));
  const save = async (change: (configured: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const current = await (await page.request.get(`/api/v1/workbenches/${id}/agent-config`)).json();
    const snap = current.snapshot;
    const res = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, {
      headers: { "if-match": `"${current.version}"` },
      data: {
        model: { catalog_entry_id: snap.model.catalog_entry_id },
        parameters: snap.parameters ?? {},
        tools: change(pick(snap.tools, ["tool_id", "version"])),
        skills: pick(snap.skills, ["skill_id", "version"]),
        ...(snap.prompts ? { prompts: pick(snap.prompts, ["prompt_id", "version"]) } : {}),
      },
    });
    expect(res.status(), await res.text()).toBe(201);
  };
  let added = false;
  await save((configured) => {
    if (configured.some((t) => t.tool_id === "read_file")) return configured;
    added = true;
    return [...configured, { tool_id: read!.tool_id, version: read!.version }];
  });
  return async () => {
    if (added) await save((configured) => configured.filter((t) => t.tool_id !== "read_file"));
  };
}

test("@ lists workbench files by path, adds removable chips, and keeps an unselected file name as plain text", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const name = `${unique("dup")}.txt`;
  const [a, b] = [nested("alpha"), nested("beta")];
  const first = await apiUpload(page, `/${a}/${name}`, "alpha copy");
  const second = await apiUpload(page, `/${b}/${name}`, "beta copy");
  await newChat(page);
  const posts = messagePosts(page);

  await composer(page).fill("Compare");
  await mention(page, name.slice(0, 12));
  // Same name twice: each option shows its path, and the list is keyboard driven from the composer.
  await expect(options(page)).toHaveCount(2);
  await expect(options(page).nth(0)).toContainText(`/${a}/${name}`);
  await expect(options(page).nth(1)).toContainText(`/${b}/${name}`);
  await expect(composer(page)).toHaveAttribute("aria-activedescendant", (await options(page).nth(0).getAttribute("id"))!);
  await composer(page).press("ArrowDown");
  await expect(options(page).nth(1)).toHaveAttribute("aria-selected", "true");
  await composer(page).press("Enter");
  await expect(chip(page, name, `/${b}`)).toContainText("v1");
  await expect(composer(page)).toHaveValue("Compare ");
  await expect(composer(page)).toBeFocused();

  // Picking the same file again adds nothing and keeps the typed text; the alert says why.
  await mention(page, name.slice(0, 12));
  await composer(page).press("ArrowDown");
  await composer(page).press("Enter");
  await expect(chat(page).getByRole("alert")).toHaveText(`/${b}/${name} is already referenced in this message.`);
  await expect(composer(page)).toHaveValue(`Compare  @${name.slice(0, 12)}`);
  await expect(chips(page)).toHaveCount(1);

  // Escape closes the list without picking; the typed text stays as text.
  await mention(page, name.slice(0, 12));
  await composer(page).press("Escape");
  await expect(chat(page).getByRole("listbox", { name: "Files to reference" })).toHaveCount(0);
  await composer(page).press("Backspace"); // the caret is still in the @ reference, which stays dismissed
  await expect(chat(page).getByRole("listbox", { name: "Files to reference" })).toHaveCount(0);
  await composer(page).fill("Compare ");
  await mention(page, name.slice(0, 12));
  await options(page).filter({ hasText: `/${a}/${name}` }).click();
  await expect(chips(page)).toHaveCount(2);

  // Remove one; focus stays in the composer.
  await chat(page).getByRole("button", { name: `Remove /${a}/${name}`, exact: true }).click();
  await expect(chips(page)).toHaveCount(1);
  await expect(composer(page)).toBeFocused();

  // A typed file name that wasn't selected is text, not a reference.
  await composer(page).fill(`Also look at ${name} please`);
  await send(page).click();
  await expect(conversation(page).getByTestId("entry-user").last()).toContainText(`Also look at ${name} please`);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.text).toBe(`Also look at ${name} please`);
  expect(posts[0]!.file_refs).toEqual([{ version_id: second.id }]);
  expect(first.id).not.toBe(second.id);
  await expect(conversation(page).getByTestId("sent-attachment")).toHaveText([new RegExp(`^${esc(name)} v1 · /${b}/${esc(name)}$`)]);
  await expect(chips(page)).toHaveCount(0);
});

test("dropped desktop files upload to /uploads with progress, keep the draft, and are never sent by the drop", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [mine, other] = [await titledChat(page, "Drop here"), await titledChat(page, "Elsewhere")];
  await page.reload();
  await thread(page, mine).click();
  await expect(composer(page)).toBeVisible();
  const posts = messagePosts(page);
  const [x, y] = [`${unique("drop-x")}.txt`, `${unique("drop-y")}.txt`];
  const held: Array<() => void> = [];
  const paths: string[] = [];
  await page.route(FILES_ROUTE, async (route) => {
    if (route.request().method() === "POST") {
      paths.push(uploadedPath(route.request()) ?? "?");
      await new Promise<void>((resolve) => held.push(resolve));
    }
    await route.fallback();
  });
  await composer(page).fill("Draft that must survive");
  await dropFiles(page, form(page), [{ name: x, text: "x bytes" }, { name: y, text: "y bytes" }]);

  await expect(chip(page, x, "/uploads")).toContainText("Uploading…");
  await expect(chip(page, y, "/uploads")).toContainText("Waiting to upload");
  await expect(chat(page).getByRole("progressbar", { name: `Uploading ${x}` })).toBeVisible();
  await expect(status(page)).toHaveText(`Uploading file 1 of 2 to /uploads in CoWoS-AP6: ${x}…`);
  await expect(send(page)).toBeDisabled();
  await expect(chat(page).getByText("Waiting for 2 files to finish uploading before sending.", { exact: true })).toBeVisible();
  await composer(page).press("Enter"); // sending stays impossible while uploads are pending
  await expect.poll(() => held.length).toBe(1);
  held.shift()!();
  await expect(status(page)).toHaveText(`Uploading file 2 of 2 to /uploads in CoWoS-AP6: ${y}…`);
  await expect.poll(() => held.length).toBe(1);
  held.shift()!();
  await expect(status(page)).toHaveText(`Uploaded ${x} (v1), ${y} (v1) to /uploads in CoWoS-AP6.`);
  expect(paths).toEqual([`/uploads/${x}`, `/uploads/${y}`]);
  // Create-only: every chat upload sends expected_version=0.
  await expect(chip(page, x, "/uploads")).toContainText("v1");
  await expect(composer(page)).toHaveValue("Draft that must survive");
  expect(posts).toHaveLength(0);
  await expect(send(page)).toBeEnabled();

  // The chips survive switching chats (same workbench + session key as the draft).
  await thread(page, other).click();
  await expect(composer(page)).toHaveValue("");
  await expect(chips(page)).toHaveCount(0);
  await thread(page, mine).click();
  await expect(chips(page)).toHaveCount(2);
  await expect(composer(page)).toHaveValue("Draft that must survive");

  await send(page).click();
  await expect(conversation(page).getByTestId("sent-attachment")).toHaveCount(2);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.file_refs).toHaveLength(2);
});

test("a failed upload offers Retry, blocks Send until it succeeds, and keeps focus in the composer", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await newChat(page);
  const name = `${unique("busy")}.txt`;
  let busy = true;
  await page.route(FILES_ROUTE, async (route: Route) => {
    if (route.request().method() === "POST" && busy) {
      busy = false;
      return route.fulfill({ status: 503, json: { code: "staging_capacity_exceeded", message: "Staging capacity exceeded", request_id: "e2e" } });
    }
    await route.fallback();
  });
  await composer(page).fill("With a retry");
  await dropFiles(page, form(page), [{ name, text: "retry me" }]);
  await expect(chip(page, name, "/uploads")).toContainText("Failed: Storage is busy with other uploads. Wait a moment, then retry.");
  await expect(status(page)).toHaveText(`Couldn't upload ${name} to /uploads in CoWoS-AP6. Storage is busy with other uploads. Wait a moment, then retry.`);
  await expect(send(page)).toBeDisabled();
  await expect(chat(page).getByText("Retry or remove the file that failed before sending.", { exact: true })).toBeVisible();
  await chat(page).getByRole("button", { name: `Retry ${name}`, exact: true }).click();
  await expect(chip(page, name, "/uploads")).toContainText("v1");
  await expect(composer(page)).toBeFocused();
  await expect(send(page)).toBeEnabled();
});

test("after a lost answer, Retry gets the file's own version back (same Idempotency-Key), not a same-name question", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await newChat(page);
  const name = `${unique("lost")}.txt`;
  let dropAnswer = true;
  const keys: (string | undefined)[] = [];
  await page.route(FILES_ROUTE, async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"]);
    if (!dropAnswer) return route.fallback();
    dropAnswer = false;
    await route.fetch(); // the server commits the create-only upload...
    await route.abort("connectionreset"); // ...but the answer is lost
  });
  await composer(page).fill("With a lost answer");
  await dropFiles(page, form(page), [{ name, text: "saved once" }]);
  await expect(chip(page, name, "/uploads")).toContainText(
    "Failed: The connection was lost before the server answered. Retry: if the file was already saved, the server returns that version instead of adding another.",
  );
  await chat(page).getByRole("button", { name: `Retry ${name}`, exact: true }).click();
  // Without the key, the create-only retry would have hit its own file (409) and asked about a same-named file.
  await expect(chip(page, name, "/uploads")).toContainText("v1");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
  expect(keys[1]).toBe(keys[0]);
  await expect(send(page)).toBeEnabled();
});

test("a same-named file in /uploads asks every time: keep both, new version, cancel or decide later", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const name = `${unique("same")}.txt`;
  const base = name.replace(/\.txt$/, "");
  const existing = await apiUpload(page, `/uploads/${name}`, "already there");
  await newChat(page);
  const dialog = page.getByRole("dialog", { name: `${name} already exists` });

  await dropFiles(page, form(page), [{ name, text: "mine one" }]);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`/uploads/${name} is at version 1.`);
  await dialog.getByRole("button", { name: "Keep both", exact: true }).click();
  await expect(chip(page, `${base} (2).txt`, "/uploads")).toContainText("v1");
  await expect(composer(page)).toBeFocused();

  await dropFiles(page, form(page), [{ name, text: "mine two" }]);
  await dialog.getByRole("button", { name: "Upload as new version", exact: true }).click();
  await expect(chip(page, name, "/uploads")).toContainText("v2");

  // Escape keeps the file waiting for a decision; its chip reopens the dialog; Cancel uploads nothing.
  await dropFiles(page, form(page), [{ name, text: "mine three" }]);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(chips(page).filter({ hasText: "Already exists: choose what to do" })).toHaveCount(1);
  await expect(send(page)).toBeDisabled();
  await chat(page).getByRole("button", { name: "Choose…", exact: true }).click();
  await dialog.getByRole("button", { name: "Cancel upload", exact: true }).click();
  await expect(chips(page)).toHaveCount(2);

  const versions = (await (await page.request.get(`/api/v1/files/${existing.file_id}/versions`)).json()) as { version: number }[];
  expect(versions.map((v) => v.version)).toEqual([2, 1]);
  const search = (await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/search?q=${encodeURIComponent(base)}`)).json()) as { path: string }[];
  expect(search.map((f) => f.path).sort()).toEqual([`/uploads/${base} (2).txt`, `/uploads/${name}`]);
});

test("a sent reference pins its exact version, survives later edits and renames, and the agent reads its bytes", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const restore = await enableReadFile(page);
  const dir = nested("pinned");
  const name = `${unique("notes")}.txt`;
  const marker = unique("marker");
  const v1 = await apiUpload(page, `/${dir}/${name}`, `first ${marker}`);
  const sessionId = await newChat(page);
  await composer(page).fill("What does it say?");
  await mention(page, name.slice(0, 14));
  await composer(page).press("Enter");
  await expect(chip(page, name, `/${dir}`)).toContainText("v1");
  // A newer version exists before the message is sent: the agent must still read the pinned v1.
  await apiUpload(page, `/${dir}/${name}`, `second ${marker}`);
  await send(page).click();

  // The agent's read_file call reads the referenced bytes; its reply quotes them.
  await expect(chat(page).getByTestId("live-run")).toHaveCount(0, { timeout: 20_000 });
  await restore();
  await expect(conversation(page).getByTestId("tool-card").last()).toContainText("read_file");
  await expect(conversation(page).getByTestId("tool-card").last()).toContainText("Done");
  await expect(conversation(page).getByTestId("entry-assistant").last()).toContainText(`first ${marker}`);
  await expect(conversation(page).getByTestId("entry-assistant").last()).not.toContainText(`second ${marker}`);

  // A rename doesn't change what the sent message refers to either.
  expect((await page.request.patch(`/api/v1/files/${v1.file_id}`, { data: { name: `renamed-${name}` } })).ok()).toBeTruthy();
  await page.reload();
  await threads(page).getByRole("button").filter({ hasText: /^What does it say\?/ }).first().click();
  const sent = conversation(page).getByTestId("sent-attachment");
  await expect(sent).toHaveText([`${name} v1 · /${dir}/${name}`]);
  await expect(sent).toHaveAttribute("data-version-id", v1.id);
  const transcript = (await (await page.request.get(`/api/v1/sessions/${sessionId}/transcript`)).json()) as { items: { entry_kind: string; message: { attachments?: { version_id: string; version: number }[] } }[] };
  expect(transcript.items.find((e) => e.entry_kind === "user")!.message.attachments).toEqual([expect.objectContaining({ version_id: v1.id, version: 1 })]);
});

test("a reference deleted before sending is refused with an actionable error, never silently sent", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const name = `${unique("vanish")}.txt`;
  const v = await apiUpload(page, `/${nested("gone")}/${name}`, "short-lived");
  await newChat(page);
  const posts = messagePosts(page);
  await composer(page).fill("Read the vanished file");
  await mention(page, name.slice(0, 14));
  await composer(page).press("Enter");
  await expect(chips(page)).toContainText(["v1"]);
  expect((await page.request.delete(`/api/v1/files/${v.file_id}`)).status()).toBe(204);
  await send(page).click();
  await expect(chat(page).getByRole("alert")).toHaveText("A referenced file is no longer available: deleted, or you no longer have access. Remove it, then send again.");
  await expect(chips(page)).toContainText([/unavailable: it was deleted or you no longer have access to it\. Remove it to send\./]);
  await expect(send(page)).toBeDisabled();
  await expect(conversation(page).getByTestId("entry-user")).toHaveCount(0);
  expect(posts).toHaveLength(1);
  await chat(page).getByRole("button", { name: /^Remove \// }).click();
  await send(page).click();
  await expect(conversation(page).getByTestId("entry-user")).toHaveCount(1);
  expect(posts.at(-1)!.file_refs).toBeUndefined();
});

test("viewers get no composer or upload, and the server refuses their uploads and messages", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await expect(chat(page)).toContainText("Viewers can read this workbench's files but can't chat with the agent here.");
  await expect(chat(page).getByRole("button", { name: "Attach files…" })).toHaveCount(0);
  await expect(composer(page)).toHaveCount(0);
  const id = workbenchIdOf(page);
  const upload = await page.request.post(`/api/v1/workbenches/${id}/files`, {
    multipart: { path: "/uploads/viewer.txt", expected_version: "0", file: { name: "viewer.txt", mimeType: "text/plain", buffer: Buffer.from("no") } },
  });
  expect(upload.status()).toBe(403);
  expect((await page.request.post("/api/v1/sessions", { data: { workbench_id: id } })).status()).toBe(403);
});

test("an upload refused for permission shows why, offers no retry, and keeps Send blocked", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await newChat(page);
  await page.route(FILES_ROUTE, (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 403, json: { code: "forbidden", message: "Forbidden", request_id: "e2e" } }) : route.fallback(),
  );
  const name = `${unique("denied")}.txt`;
  await composer(page).fill("Denied");
  // The keyboard path: Attach files… opens the file picker.
  const chooser = page.waitForEvent("filechooser");
  await chat(page).getByRole("button", { name: "Attach files…", exact: true }).focus();
  await page.keyboard.press("Enter");
  await (await chooser).setFiles([{ name, mimeType: "text/plain", buffer: Buffer.from("denied") }]);
  await expect(chip(page, name, "/uploads")).toContainText("Failed: You don't have permission to upload files to this workbench.");
  await expect(chat(page).getByRole("button", { name: `Retry ${name}` })).toHaveCount(0);
  await expect(send(page)).toBeDisabled();
});

test("in the compact layout the upload status is still announced while another pane is showing", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkbench(page, "CoWoS-AP6");
  const panes = page.getByRole("tablist", { name: "Workspace panes", exact: true });
  await panes.getByRole("tab", { name: "Chat", exact: true }).click();
  await newChat(page);
  const held: Array<() => void> = [];
  await page.route(FILES_ROUTE, async (route) => {
    if (route.request().method() === "POST") await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  const name = `${unique("compact")}.txt`;
  await dropFiles(page, form(page), [{ name, text: "compact" }]);
  await expect(status(page)).toHaveText(`Uploading file 1 of 1 to /uploads in CoWoS-AP6: ${name}…`);
  await panes.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(composer(page)).toBeHidden();
  await expect.poll(() => held.length).toBe(1);
  held.shift()!();
  await expect(status(page)).toHaveText(`Uploaded ${name} (v1) to /uploads in CoWoS-AP6.`);
});

test("while a narrower @ search is pending, Enter neither picks an older result nor sends the message", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = nested("narrow");
  const stem = unique("nar");
  await apiUpload(page, `/${dir}/${stem}-a.txt`, "a");
  await apiUpload(page, `/${dir}/${stem}-ab.txt`, "ab");
  await newChat(page);
  const posts = messagePosts(page);
  await composer(page).fill("Look at");
  await mention(page, `${stem}-a`);
  await expect(options(page)).toHaveCount(2);

  const held: Array<() => void> = [];
  await page.route("**/api/v1/workbenches/*/search?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === `${stem}-ab`) await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await composer(page).press("b");
  await expect(options(page)).toHaveCount(0); // the older answer is stale, not selectable
  await composer(page).press("Enter");
  await expect.poll(() => held.length).toBe(1);
  await expect(chips(page)).toHaveCount(0);
  expect(posts).toHaveLength(0);
  await expect(composer(page)).toHaveValue(`Look at @${stem}-ab`);
  held.shift()!();
  await expect(options(page)).toHaveCount(1);
  await composer(page).press("Enter");
  await expect(chip(page, `${stem}-ab.txt`, `/${dir}`)).toContainText("v1");
  expect(posts).toHaveLength(0);
});

test("the highlighted @ option stays in view and named by aria-activedescendant", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = nested("many");
  const stem = unique("many");
  for (let i = 0; i < 14; i++) await apiUpload(page, `/${dir}/${stem}-${String(i).padStart(2, "0")}.txt`, String(i));
  await newChat(page);
  await mention(page, stem);
  await expect(options(page)).toHaveCount(14);
  await composer(page).press("ArrowUp"); // wraps to the last option, below the list's visible height
  const last = options(page).nth(13);
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(composer(page)).toHaveAttribute("aria-activedescendant", (await last.getAttribute("id"))!);
  await expect(last).toBeInViewport();
  await composer(page).press("ArrowDown");
  await expect(options(page).nth(0)).toBeInViewport();
});

test("queued same-name questions are separate: the next file's dialog starts on its title, so Enter can't answer it", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [one, two] = [`${unique("q1")}.txt`, `${unique("q2")}.txt`];
  await apiUpload(page, `/uploads/${one}`, "old one");
  await apiUpload(page, `/uploads/${two}`, "old two");
  await newChat(page);
  await dropFiles(page, form(page), [{ name: one, text: "new one" }, { name: two, text: "new two" }]);
  const first = page.getByRole("dialog", { name: `${one} already exists` });
  await expect(first).toBeVisible();
  await expect(first.getByRole("heading", { name: `${one} already exists` })).toBeFocused();
  await first.getByRole("button", { name: "Upload as new version", exact: true }).focus();
  // Two Enters with no wait in between: the second lands on the next file's title, never on its choices.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");

  const second = page.getByRole("dialog", { name: `${two} already exists` });
  await expect(second).toBeVisible();
  await expect(second.getByRole("heading", { name: `${two} already exists` })).toBeFocused();
  await page.waitForTimeout(300); // give a wrongly applied choice time to close the dialog
  await expect(second).toBeVisible(); // still undecided: the chips behind the modal dialog are hidden from the a11y tree
  await second.getByRole("button", { name: "Cancel upload", exact: true }).click();
  await expect(chip(page, one, "/uploads")).toContainText("v2");
  await expect(chips(page)).toHaveCount(1);
});

test("in the compact layout a same-name question waits behind Choose… until Chat is showing again", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkbench(page, "CoWoS-AP6");
  const name = `${unique("bg")}.txt`;
  await apiUpload(page, `/uploads/${name}`, "already");
  const panes = page.getByRole("tablist", { name: "Workspace panes", exact: true });
  await panes.getByRole("tab", { name: "Chat", exact: true }).click();
  await newChat(page);
  const held: Array<() => void> = [];
  await page.route(FILES_ROUTE, async (route) => {
    if (route.request().method() === "POST") await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await dropFiles(page, form(page), [{ name, text: "mine" }]);
  await expect.poll(() => held.length).toBe(1);
  const filesTab = panes.getByRole("tab", { name: "Files", exact: true });
  await filesTab.click();
  held.shift()!();
  await expect(status(page)).toHaveText(`/uploads/${name} already exists: choose whether to add a version, keep both or cancel.`);
  const dialog = page.getByRole("dialog", { name: `${name} already exists` });
  await expect(dialog).toHaveCount(0); // never over the Files pane
  await expect(filesTab).toHaveAttribute("aria-selected", "true");

  await panes.getByRole("tab", { name: "Chat", exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel upload", exact: true }).click();
  await expect(composer(page)).toBeFocused();
  await expect(chips(page)).toHaveCount(0);
});

test("a 422 that isn't about references (config_invalid) keeps its own message and leaves the references alone", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const name = `${unique("cfg")}.txt`;
  await apiUpload(page, `/${nested("cfg")}/${name}`, "cfg");
  await newChat(page);
  await composer(page).fill("Config problem");
  await mention(page, name.slice(0, 12));
  await composer(page).press("Enter");
  await expect(chips(page)).toContainText(["v1"]);
  await page.route("**/api/v1/sessions/*/messages", (route) =>
    route.fulfill({ status: 422, json: { code: "config_invalid", message: "The configured model is withdrawn", request_id: "e2e" } }),
  );
  await send(page).click();
  await expect(chat(page).getByRole("alert")).toHaveText("Couldn't send: The configured model is withdrawn. Try again.");
  await expect(chips(page)).toContainText(["v1"]);
  await expect(send(page)).toBeEnabled();
});

test("the same-name question never opens over the fullscreen viewer (Chat is inert); it waits until fullscreen ends", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const name = `${unique("fs")}.txt`;
  const dir = nested("fsview");
  await apiUpload(page, `/uploads/${name}`, "already");
  await apiUpload(page, `/${dir}/view.txt`, "viewer file");
  await page.reload();
  await newChat(page);
  const held: Array<() => void> = [];
  await page.route(FILES_ROUTE, async (route) => {
    if (route.request().method() === "POST") await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await dropFiles(page, form(page), [{ name, text: "mine" }]);
  await expect.poll(() => held.length).toBe(1);
  await openFile(page, `/${dir}/view.txt`);
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
  await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeVisible();
  held.shift()!();
  await expect(status(page)).toHaveText(`/uploads/${name} already exists: choose whether to add a version, keep both or cancel.`);
  const dialog = page.getByRole("dialog", { name: `${name} already exists` });
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Exit fullscreen" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel upload", exact: true }).click();
  await expect(chips(page)).toHaveCount(0);
});

test("a send clears only the references it sent: one added while it was pending stays for the next message", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const [a, b] = [`${unique("sent-a")}.txt`, `${unique("sent-b")}.txt`];
  await newChat(page);
  const posts = messagePosts(page);
  await dropFiles(page, form(page), [{ name: a, text: "a" }]);
  await expect(chip(page, a, "/uploads")).toContainText("v1");
  const held: Array<() => void> = [];
  await page.route("**/api/v1/sessions/*/messages", async (route) => {
    await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await composer(page).fill("First message");
  await send(page).click();
  await expect.poll(() => held.length).toBe(1);
  await dropFiles(page, form(page), [{ name: b, text: "b" }]);
  await expect(chip(page, b, "/uploads")).toContainText("v1");
  held.shift()!();
  await expect(conversation(page).getByTestId("entry-user").last()).toContainText("First message");
  await expect(chips(page)).toHaveCount(1);
  await expect(chip(page, b, "/uploads")).toContainText("v1");
  expect(posts[0]!.file_refs).toHaveLength(1);
});
