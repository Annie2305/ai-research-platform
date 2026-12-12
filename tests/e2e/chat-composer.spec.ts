import { expect, test, type Locator, type Page, type Route, type TestInfo } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, openWorkbench, unique } from "./helpers";

/**
 * HC-09: the chat composer is one input surface. File references sit at its top, the message takes the most room, and a
 * quiet bottom row holds the attachment controls (lower left) and Send (lower right). The keyboard hint is for screen
 * readers only. Each state (empty, typing, attachment, error, streaming) is checked in light and dark, at desktop and
 * compact widths, for horizontal overflow and controls that leave the composer; screenshots are attached to the report.
 * The action row is also checked at the 280 px desktop Chat pane minimum and a 320 px phone (idle, running, cancelling),
 * and in a short landscape pane with Threads open, many chips and a pending upload.
 * Mock backend only (chat-attachments.spec.ts covers the reference flows on both backends).
 */

clearPreferencesEachTest();

const FILES_ROUTE = "**/api/v1/workbenches/*/files";
const RUN_EVENTS_ROUTE = "**/api/v1/agent-runs/*/events";
const MESSAGES_ROUTE = "**/api/v1/sessions/*/messages";
const HINT = "Enter sends; Shift+Enter adds a line. Type @ to reference a file, or drop files here.";
const DESKTOP = { width: 1440, height: 900 };
const COMPACT = { width: 390, height: 844 };
const PHONE = { width: 320, height: 568 };
/** HC-02's short compact size (a 1440 × 900 desktop at 200% zoom); with Threads open the Chat pane is about 250 px tall. */
const SHORT_LANDSCAPE = { width: 720, height: 450 };

const threads = (page: Page) => page.getByRole("region", { name: "Threads", exact: true });
const chat = (page: Page) => page.getByTestId("panel-chat");
const conversation = (page: Page) => chat(page).getByRole("log", { name: "Conversation" });
const form = (page: Page) => chat(page).getByRole("form", { name: "Message composer", exact: true });
const surface = (page: Page) => form(page).getByTestId("composer-surface");
const composer = (page: Page) => chat(page).getByRole("textbox", { name: "Message", exact: true });
const button = (page: Page, name: string) => chat(page).getByRole("button", { name, exact: true });
const chips = (page: Page) => chat(page).getByRole("list", { name: "Referenced files", exact: true }).getByRole("listitem");
const options = (page: Page) => chat(page).getByRole("listbox", { name: "Files to reference", exact: true }).getByRole("option");

async function newChat(page: Page, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await openWorkbench(page, "CoWoS-AP6");
  if (size.width < 900) await page.getByRole("tablist", { name: "Workspace panes", exact: true }).getByRole("tab", { name: "Chat", exact: true }).click();
  await threads(page).getByRole("button", { name: "New chat", exact: true }).click();
  await expect(composer(page)).toBeVisible();
}

async function dropFiles(page: Page, target: Locator, files: { name: string; text: string }[]) {
  const data = await page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([f.text], f.name, { type: "text/plain" }));
    return dt;
  }, files);
  for (const type of ["dragenter", "dragover", "drop"]) await target.dispatchEvent(type, { dataTransfer: data });
}

/**
 * Layout problems in the composer (an empty list is a pass): horizontal overflow; the message or an action-row button
 * not fully visible, after clipping by every scroll container up to the Chat pane, the pane's top and bottom edges and
 * the viewport; the action row outside the surface; a scrolling area (status, chips) with content but no room; a text
 * line or a chip in the status area or the chip list cut part-way by a clipping ancestor (each must be fully visible or
 * fully hidden); status text reaching into the surface.
 */
async function layoutProblems(page: Page) {
  return form(page).evaluate((formEl) => {
    const problems: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) problems.push(`page is ${document.documentElement.scrollWidth - innerWidth}px too wide`);
    if (formEl.scrollWidth > formEl.clientWidth) problems.push(`composer is ${formEl.scrollWidth - formEl.clientWidth}px too wide`);
    const paneEl = formEl.closest<HTMLElement>("[data-testid=panel-chat]")!;
    const nameOf = (el: Element) => el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40) ?? el.tagName;
    /** The part of `el` that can be seen: its box cut by each clipping ancestor up to the pane, and by the viewport. */
    const seen = (el: Element, box?: DOMRect) => {
      const r = box ?? el.getBoundingClientRect();
      let [l, t, rr, b] = [r.left, r.top, r.right, r.bottom];
      const cut = (c: DOMRect | { left: number; top: number; right: number; bottom: number }) => {
        [l, t, rr, b] = [Math.max(l, c.left), Math.max(t, c.top), Math.min(rr, c.right), Math.min(b, c.bottom)];
      };
      for (let a = el.parentElement; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (a === paneEl || cs.overflowX !== "visible" || cs.overflowY !== "visible") cut(a.getBoundingClientRect());
        if (a === paneEl) break;
      }
      cut({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
      return { r, l, t, rr, b };
    };
    const fully = (el: Element) => {
      const { r, l, t, rr, b } = seen(el);
      return l <= r.left + 0.5 && t <= r.top + 0.5 && rr >= r.right - 0.5 && b >= r.bottom - 0.5;
    };
    for (const el of formEl.querySelectorAll("textarea, [data-testid=composer-actions] button")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (!fully(el)) problems.push(`${nameOf(el)} is not fully visible`);
    }
    const surfaceBox = formEl.querySelector("[data-testid=composer-surface]")!.getBoundingClientRect();
    const row = formEl.querySelector("[data-testid=composer-actions]")!.getBoundingClientRect();
    if (row.top < surfaceBox.top - 0.5 || row.bottom > surfaceBox.bottom + 0.5 || row.left < surfaceBox.left - 0.5 || row.right > surfaceBox.right + 0.5) problems.push("the action row leaves the surface");
    for (const el of formEl.querySelectorAll("[data-testid=composer-status], [aria-label='Referenced files']")) {
      if (el.scrollHeight <= 4) continue;
      const { t, b } = seen(el);
      if (b - t < Math.min(12, el.scrollHeight)) problems.push(`${el.getAttribute("data-testid") ?? nameOf(el)} has no room`);
    }
    /** Partly visible: some of `box` shows and some is cut off by a clipping ancestor of `el` (or the pane, viewport). */
    const partly = (el: Element, box: DOMRect) => {
      const { l, t, rr, b } = seen(el, box);
      const shows = rr - l > 0.5 && b - t > 0.5;
      const whole = l <= box.left + 0.5 && t <= box.top + 0.5 && rr >= box.right - 0.5 && b >= box.bottom - 0.5;
      return shows && !whole;
    };
    const range = document.createRange();
    for (const area of formEl.querySelectorAll("[data-testid=composer-status], [aria-label='Referenced files']")) {
      for (const chip of area.querySelectorAll("[data-testid=file-chip]")) if (partly(chip, chip.getBoundingClientRect())) problems.push(`chip "${chip.textContent?.slice(0, 30)}" is cut part-way`);
      const walker = document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement!;
        if (!node.textContent?.trim() || parent.closest(".sr-only") || parent.getBoundingClientRect().width <= 1) continue;
        range.selectNodeContents(node);
        for (const line of Array.from(range.getClientRects())) {
          if (line.height > 0 && partly(parent, line)) problems.push(`text line "${node.textContent.trim().slice(0, 30)}…" is cut part-way`);
        }
      }
    }
    const statusEl = formEl.querySelector("[data-testid=composer-status]")!;
    const statusBottom = Math.min(statusEl.getBoundingClientRect().bottom, statusEl.getBoundingClientRect().top + statusEl.clientHeight);
    if (statusEl.scrollHeight > 4 && statusBottom > surfaceBox.top + 0.5) problems.push("the status area reaches into the surface");
    for (const el of formEl.querySelectorAll("button, textarea, [role=listbox], [role=option], [data-testid=file-chip], [role=alert] p")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.left < surfaceBox.left - 13 || r.right > surfaceBox.right + 13) problems.push(`${nameOf(el)} leaves the composer`);
    }
    // Content wider than its own box (an unbroken name or path pushing out of a picker option or an alert line).
    for (const el of formEl.querySelectorAll("[role=listbox], [role=option], [role=alert] p")) {
      if (el.scrollWidth > el.clientWidth + 0.5) problems.push(`${nameOf(el)} overflows by ${el.scrollWidth - el.clientWidth}px`);
    }
    return problems;
  });
}

/** Shrinks the desktop Chat pane to its minimum (280 px) with the keyboard. */
async function narrowestChatPane(page: Page) {
  await page.getByRole("separator", { name: "Resize Chat", exact: true }).focus();
  for (let i = 0; i < 60 && (await chat(page).boundingBox())!.width > 281; i++) await page.keyboard.press("ArrowRight");
  const width = (await chat(page).boundingBox())!.width;
  expect(width).toBeGreaterThanOrEqual(279);
  expect(width).toBeLessThan(290);
}

/** Whether an element is shown whole: its box isn't cut by any clipping ancestor, the Chat pane or the viewport. */
const fullyVisible = (l: Locator) =>
  l.evaluate((el) => {
    const r = el.getBoundingClientRect();
    let [left, top, right, bottom] = [r.left, r.top, r.right, r.bottom];
    const pane = el.closest("[data-testid=panel-chat]");
    for (let a = el.parentElement; a; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (a === pane || cs.overflowX !== "visible" || cs.overflowY !== "visible") {
        const c = a.getBoundingClientRect();
        [left, top, right, bottom] = [Math.max(left, c.left), Math.max(top, c.top), Math.min(right, c.right), Math.min(bottom, c.bottom)];
      }
      if (a === pane) break;
    }
    [left, top, right, bottom] = [Math.max(left, 0), Math.max(top, 0), Math.min(right, innerWidth), Math.min(bottom, innerHeight)];
    return left <= r.left + 0.5 && top <= r.top + 0.5 && right >= r.right - 0.5 && bottom >= r.bottom - 0.5 && r.width > 0;
  });

/** The focus-related computed styles of an element. */
const focusStyle = (l: Locator) => l.evaluate((el) => { const cs = getComputedStyle(el); return `${cs.boxShadow} | ${cs.outlineStyle} ${cs.outlineWidth} | ${cs.borderColor}`; });

/** The bottom row: attachment controls at the lower left, Send at the lower right, both below the message. */
async function expectGrouping(page: Page) {
  const [s, t, attach, send] = await Promise.all([surface(page), composer(page), button(page, "Attach files…"), button(page, "Send")].map((l) => l.boundingBox()));
  expect(s && t && attach && send).toBeTruthy();
  expect(attach!.x - s!.x).toBeLessThan(16);
  expect(s!.x + s!.width - (send!.x + send!.width)).toBeLessThan(16);
  expect(attach!.y).toBeGreaterThanOrEqual(t!.y + t!.height - 1);
  expect(Math.abs(attach!.y + attach!.height / 2 - (send!.y + send!.height / 2))).toBeLessThan(2);
  expect(t!.width).toBeGreaterThan(s!.width - 4); // the message spans the whole surface
}

async function check(page: Page, info: TestInfo, state: string) {
  for (const dark of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle("dark", on), dark);
    expect(await layoutProblems(page), `${state}, ${dark ? "dark" : "light"}`).toEqual([]);
    await expect(button(page, "Send")).toBeInViewport();
    await expect(button(page, "Attach files…")).toBeInViewport();
    const width = page.viewportSize()!.width;
    const name = `${state}-${width}-${dark ? "dark" : "light"}.png`;
    const path = info.outputPath(name);
    await chat(page).screenshot({ path, animations: "disabled" });
    await info.attach(name, { path, contentType: "image/png" });
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

test("one surface: the message first, attachment controls lower left, Send lower right, no visible helper copy", async ({ page }) => {
  await newChat(page, DESKTOP);
  await expect(surface(page)).toBeVisible();
  for (const name of ["Attach files…", "Reference a workbench file", "Insert prompt", "Send"]) await expect(surface(page).getByRole("button", { name, exact: true })).toBeVisible();
  await expect(composer(page)).toHaveAttribute("placeholder", "Ask about this workbench…");
  // The keyboard hint is still the message's description, but it isn't shown.
  await expect(composer(page)).toHaveAccessibleDescription(HINT);
  const hint = form(page).getByText(HINT, { exact: true });
  expect(await hint.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
  await expectGrouping(page);

  // The message gets the most room and grows with its text, up to a limit.
  const before = (await composer(page).boundingBox())!.height;
  expect(before).toBeGreaterThanOrEqual(64);
  await composer(page).fill(Array.from({ length: 5 }, (_, i) => `line ${i + 1}`).join("\n"));
  expect((await composer(page).boundingBox())!.height).toBeGreaterThan(before);
  await composer(page).fill(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"));
  expect((await composer(page).boundingBox())!.height).toBeLessThanOrEqual(192 + 1);
  await expectGrouping(page);

  // Focus shows: the surface draws a ring while the message has focus, and each control reached with Tab draws its own.
  const controls = ["Attach files…", "Reference a workbench file", "Insert prompt", "Send"];
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; }" }); // compare settled styles
  await composer(page).blur();
  const unfocused = { surface: await focusStyle(surface(page)), ...Object.fromEntries(await Promise.all(controls.map(async (n) => [n, await focusStyle(button(page, n))] as const))) };
  await composer(page).focus();
  const ringed = await focusStyle(surface(page));
  expect(ringed).not.toBe(unfocused.surface);
  expect(ringed).not.toMatch(/^none/);
  for (const name of controls) {
    await page.keyboard.press("Tab");
    await expect(button(page, name)).toBeFocused();
    const focused = await focusStyle(button(page, name));
    expect(focused, name).not.toBe(unfocused[name as keyof typeof unfocused]);
    expect(focused, name).not.toMatch(/^none \| none/);
    // The surface ring belongs to the message only.
    expect(await focusStyle(surface(page))).toBe(unfocused.surface);
  }
});

test("Reference a workbench file types @ and opens the file list, by keyboard at the end and by mouse at the caret", async ({ page }) => {
  await newChat(page, DESKTOP);
  const name = unique("composer-ref");
  await apiUpload(page, `/${name}.txt`, "reference me");

  // From the keyboard the button has focus, so @ goes at the end of the text, after a space.
  await composer(page).fill("Also");
  await button(page, "Reference a workbench file").focus();
  await page.keyboard.press("Enter");
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue("Also @");
  await expect(chat(page).getByTestId("mention-popup")).toContainText("Type part of a file name or path to search this workbench.");
  await composer(page).press("Escape");
  await expect(chat(page).getByTestId("mention-popup")).toHaveCount(0);

  // A click keeps focus in the message and types @ at the caret.
  await composer(page).fill("Compare with this");
  await composer(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
  await button(page, "Reference a workbench file").click();
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue("Compare @with this");
  await composer(page).pressSequentially(name);
  await expect(options(page).first()).toBeVisible();
  await composer(page).press("Enter");
  await expect(chips(page)).toHaveCount(1);
  await expect(composer(page)).toHaveValue("Compare with this");
});

test("from the keyboard, Reference a workbench file inserts @ where the caret was, replacing a selection", async ({ page }) => {
  await newChat(page, DESKTOP);
  const activate = async () => {
    await button(page, "Reference a workbench file").focus();
    await page.keyboard.press("Enter");
    await expect(composer(page)).toBeFocused();
  };
  // Caret mid-text.
  await composer(page).fill("Compare with this");
  await composer(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
  await activate();
  await expect(composer(page)).toHaveValue("Compare @with this");
  expect(await composer(page).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([9, 9]);
  await expect(chat(page).getByTestId("mention-popup")).toBeVisible();
  await composer(page).press("Escape");

  // A selection is replaced.
  await composer(page).fill("Compare OLD with this");
  await composer(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 11));
  await activate();
  await expect(composer(page)).toHaveValue("Compare @ with this");
  expect(await composer(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(9);
});

test("inside an unfinished @token the button reopens the list for it instead of typing another @", async ({ page }) => {
  await newChat(page, DESKTOP);
  const name = unique("report");
  await apiUpload(page, `/${name}.txt`, "report bytes");
  const popup = chat(page).getByTestId("mention-popup");

  // "Compare @", Escape, button: still one @, list open again.
  await composer(page).fill("Compare ");
  await composer(page).press("End");
  await composer(page).pressSequentially("@");
  await expect(popup).toBeVisible();
  await composer(page).press("Escape");
  await expect(popup).toHaveCount(0);
  await button(page, "Reference a workbench file").click();
  await expect(composer(page)).toHaveValue("Compare @");
  await expect(popup).toContainText("Type part of a file name or path to search this workbench.");

  // "@report…", Escape, button (keyboard): the list reopens with that query; choosing a file replaces the token.
  await composer(page).pressSequentially(name);
  await expect(options(page).first()).toBeVisible();
  await composer(page).press("Escape");
  await expect(popup).toHaveCount(0);
  await button(page, "Reference a workbench file").focus();
  await page.keyboard.press("Enter");
  await expect(composer(page)).toHaveValue(`Compare @${name}`);
  await expect(options(page).filter({ hasText: `${name}.txt` })).toBeVisible();
  await composer(page).press("Enter");
  await expect(chips(page)).toHaveCount(1);
  await expect(composer(page)).toHaveValue("Compare ");
});

test("reopening never takes in text after the token: the token ends where it was when the list closed", async ({ page }) => {
  await newChat(page, DESKTOP);
  const name = unique("with");
  await apiUpload(page, `/${name}.txt`, "with bytes");
  const popup = chat(page).getByTestId("mention-popup");
  await composer(page).fill("Compare with this");
  await composer(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
  await button(page, "Reference a workbench file").click();
  await expect(composer(page)).toHaveValue("Compare @with this");
  await composer(page).press("Escape");
  await expect(popup).toHaveCount(0);
  // Reopened by keyboard: the query is still empty, not "with".
  await button(page, "Reference a workbench file").focus();
  await page.keyboard.press("Enter");
  await expect(popup).toContainText("Type part of a file name or path to search this workbench.");
  expect(await composer(page).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([9, 9]);

  // Typed text after the @ is the token; the following word isn't. Close, reopen, pick: only "@<typed>" is replaced.
  const typed = name.slice(0, -1); // all but the last character: matches only this run's file in the shared store
  await composer(page).pressSequentially(typed);
  await expect(options(page)).toHaveText([new RegExp(`^${name}\\.txt`)]);
  await composer(page).press("Escape");
  await button(page, "Reference a workbench file").click();
  await expect(composer(page)).toHaveValue(`Compare @${typed}with this`);
  await expect(options(page)).toHaveText([new RegExp(`^${name}\\.txt`)]);
  await composer(page).press("Enter");
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText(`${name}.txt`);
  await expect(composer(page)).toHaveValue("Compare with this");
});

test("an edit forgets the closed token: Backspace after Escape makes the whole @word the query and the replaced span", async ({ page }) => {
  await newChat(page, DESKTOP);
  const name = unique("rpt");
  await apiUpload(page, `/${name}with.txt`, "word");
  await composer(page).fill(`@${name}Zwith this`);
  await composer(page).press("End");
  for (let i = 0; i < "with this".length; i++) await composer(page).press("ArrowLeft"); // "@<name>Z|with this"
  await expect(chat(page).getByTestId("mention-popup")).toBeVisible();
  await composer(page).press("Escape");
  await composer(page).press("Backspace"); // removes the Z: the closed token no longer describes the draft
  await expect(composer(page)).toHaveValue(`@${name}with this`);
  await button(page, "Reference a workbench file").click();
  // The query is the whole @word, and the caret is at its end, so what is searched is what will be replaced.
  expect(await composer(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(1 + name.length + 4);
  await expect(options(page).filter({ hasText: `${name}with.txt` })).toBeVisible();
  await composer(page).press("Enter");
  await expect(chips(page).first()).toContainText(`${name}with.txt`);
  await expect(composer(page)).toHaveValue(" this");
});

test("with the caret inside a longer @word (nothing closed), the whole word is the query and is replaced", async ({ page }) => {
  await newChat(page, DESKTOP);
  const name = unique("report");
  await apiUpload(page, `/${name}.txt`, "report");
  await composer(page).fill(`@${name} tomorrow`);
  await composer(page).evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(4, 4); }); // "@rep|ort…"
  await button(page, "Reference a workbench file").focus();
  await page.keyboard.press("Enter");
  await expect(composer(page)).toBeFocused();
  expect(await composer(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(1 + name.length);
  await expect(options(page).filter({ hasText: `${name}.txt` })).toBeVisible();
  await composer(page).press("Enter");
  await expect(chips(page).first()).toContainText(`${name}.txt`);
  await expect(composer(page)).toHaveValue(" tomorrow");
});

test("an 80-character unbroken file name fits the picker and the duplicate alert at the 280 px pane", async ({ page }) => {
  await newChat(page, { width: 1000, height: 800 });
  await narrowestChatPane(page);
  const folder = unique("folder");
  const base = `${unique("x")}${"y".repeat(80)}`.slice(0, 80);
  await apiUpload(page, `/${folder}/${base}.txt`, "long");
  await composer(page).pressSequentially(`@${base.slice(0, 20)}`);
  const option = options(page).filter({ hasText: `${base}.txt` });
  await expect(option).toBeVisible();
  await expect(option).toHaveAttribute("title", `/${folder}/${base}.txt`);
  expect(await layoutProblems(page), "picker").toEqual([]);
  // The name truncates; the path beside it still shows where the file is.
  const [nameBox, pathBox] = await Promise.all([option.locator("span").first().boundingBox(), option.locator("span").last().boundingBox()]);
  expect(pathBox!.width).toBeGreaterThan(40);
  expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(pathBox!.x);
  await composer(page).press("Enter");
  await expect(chips(page)).toHaveCount(1);
  expect(await layoutProblems(page), "chip").toEqual([]);

  // Referencing it again: the alert names the whole path and wraps inside the pane.
  await composer(page).pressSequentially(`@${base.slice(0, 20)}`);
  await expect(option).toBeVisible();
  await composer(page).press("Enter");
  await expect(form(page).getByRole("alert")).toHaveText(`/${folder}/${base}.txt is already referenced in this message.`);
  expect(await layoutProblems(page), "alert").toEqual([]);
});

test("typing @name right after choosing a reference goes where the caret is (no late caret move)", async ({ page }) => {
  await newChat(page, DESKTOP);
  const [first, second] = [unique("first"), unique("second")];
  for (const name of [first, second]) await apiUpload(page, `/${name}.txt`, name);
  await composer(page).fill("Compare ");
  await composer(page).press("End");
  await composer(page).pressSequentially(`@${first}`);
  await expect(options(page).filter({ hasText: `${first}.txt` })).toBeVisible();
  // Choose with Enter and type "@" in the same task, before the browser draws a frame: a caret move deferred to the
  // next frame would then land after the "@" and send the rest of the name in front of it.
  await composer(page).evaluate((el: HTMLTextAreaElement) => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    document.execCommand("insertText", false, "@");
  });
  await composer(page).pressSequentially(second);
  await expect(composer(page)).toHaveValue(`Compare @${second}`);
  await expect(options(page).filter({ hasText: `${second}.txt` })).toBeVisible();
  await composer(page).press("Enter");
  await expect(chips(page)).toHaveCount(2);
  await expect(composer(page)).toHaveValue("Compare ");
});

test("a failed @ search is announced as a failure, not as no matches", async ({ page }) => {
  await newChat(page, DESKTOP);
  await page.route("**/api/v1/workbenches/*/search*", (route) => route.fulfill({ status: 503, json: { code: "service_unavailable", message: "Unavailable", request_id: "e2e" } }));
  await composer(page).pressSequentially("@report");
  const results = chat(page).getByRole("status", { name: "File search results", exact: true });
  await expect(chat(page).getByTestId("mention-popup")).toContainText("Couldn't search files. Keep typing to try again.");
  await expect(results).toHaveText("Couldn't search files. Keep typing to try again.");
  await page.unroute("**/api/v1/workbenches/*/search*");
  await composer(page).pressSequentially(unique("nothing"));
  await expect(results).toHaveText("0 files match.");
});

test("closing Insert prompt puts focus back on its button (Escape and Close, by keyboard)", async ({ page }) => {
  await newChat(page, DESKTOP);
  const opener = button(page, "Insert prompt");
  for (const close of ["Escape", "Close"] as const) {
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Insert message prompt", exact: true });
    await expect(dialog).toBeVisible();
    if (close === "Escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});

test("status above the surface: errors in an assertive region, other changes polite, uploads announced only once", async ({ page }) => {
  await newChat(page, DESKTOP);
  const status = form(page).getByTestId("composer-status");
  const errors = status.getByRole("alert", { name: "Message errors", exact: true });
  const polite = status.getByRole("status", { name: "Message status", exact: true });
  await expect(errors).toHaveCount(1);
  await expect(polite).toHaveCount(1);
  // Implicit live semantics: alert is assertive, status polite; neither overrides them.
  for (const [region, live] of [[errors, null], [polite, null]] as const) expect(await region.getAttribute("aria-live")).toBe(live);

  // A failed reference lookup is named in the polite region (its chip shows it visually).
  const name = unique("lookup");
  await apiUpload(page, `/${name}.txt`, "lookup");
  await page.route("**/api/v1/files/*", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 503, json: { code: "service_unavailable", message: "Unavailable", request_id: "e2e" } }) : route.fallback(),
  );
  await composer(page).pressSequentially(`@${name}`);
  await expect(options(page).first()).toBeVisible();
  await composer(page).press("Enter");
  await expect(polite).toContainText(`Couldn't look up /${name}.txt's latest version. Retry.`);
  await expect(polite).toContainText("Retry or remove the file that failed before sending.");
  await page.unroute("**/api/v1/files/*");

  // A refused send goes to the assertive region.
  await button(page, `Remove /${name}.txt`).click();
  await expect(polite).toHaveText("");
  await page.route(MESSAGES_ROUTE, (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 500, json: { code: "internal", message: "Internal error", request_id: "e2e" } }) : route.fallback(),
  );
  await composer(page).fill("Refused");
  await button(page, "Send").click();
  await expect(errors).toHaveText("Couldn't send: Internal error. Try again.");
  await page.unroute(MESSAGES_ROUTE);

  // The visible upload line isn't inside a live region here: "Attachment upload status" announces it.
  await page.route(FILES_ROUTE, async (route) => (route.request().method() === "POST" ? new Promise<void>(() => undefined) : route.fallback()));
  const upload = `${unique("upload")}.txt`;
  await dropFiles(page, form(page), [{ name: upload, text: "upload" }]);
  const line = status.locator("[data-attachment-status]");
  await expect(line).toHaveText(new RegExp(`Uploading file 1 of 1 to /uploads in CoWoS-AP6: ${upload}`));
  expect(await line.evaluate((el) => !!el.closest("[role=status],[role=alert],[aria-live]"))).toBe(false);
  await expect(page.getByRole("status", { name: "Attachment upload status", exact: true })).toHaveText(new RegExp(upload));
});

test("Enter during IME composition doesn't send; Shift+Enter adds a line; Enter sends", async ({ page }) => {
  await newChat(page, DESKTOP);
  const posts: unknown[] = [];
  page.on("request", (r) => r.method() === "POST" && /\/sessions\/[^/]+\/messages$/.test(r.url()) && posts.push(r.postDataJSON()));
  await composer(page).fill("かな");
  await composer(page).evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })));
  await composer(page).press("Shift+Enter");
  await expect(composer(page)).toHaveValue("かな\n");
  expect(posts).toHaveLength(0);
  await composer(page).press("Enter");
  await expect(conversation(page).getByTestId("entry-user").last()).toHaveText(/かな/);
  expect(posts).toHaveLength(1);
});

for (const size of [DESKTOP, COMPACT]) {
  test(`empty, typing, attachment, error and streaming states fit at ${size.width} px in light and dark`, async ({ page }, info) => {
    await newChat(page, size);
    await check(page, info, "empty");

    await composer(page).fill(`A longer question about the warpage of ${"the interposer ".repeat(12)}\nand a second line`);
    await composer(page).focus();
    await expect(composer(page)).toBeInViewport();
    await check(page, info, "typing");

    // Attachment: one upload held in flight beside a long file name.
    const held: Array<() => void> = [];
    let failNext = false;
    await page.route(FILES_ROUTE, async (route) => {
      if (route.request().method() === "POST") {
        if (failNext) return route.fulfill({ status: 503, json: { code: "staging_capacity_exceeded", message: "Staging capacity exceeded", request_id: "e2e" } });
        await new Promise<void>((resolve) => held.push(resolve));
      }
      await route.fallback();
    });
    const long = `${unique("a-very-long-file-name-for-the-compact-composer-check")}.txt`;
    await dropFiles(page, form(page), [{ name: long, text: "held" }]);
    await expect(chat(page).getByRole("progressbar", { name: `Uploading ${long}` })).toBeVisible();
    await expect(chips(page)).toHaveCount(1);
    await check(page, info, "attachment");
    await expect.poll(() => held.length).toBe(1);
    held.shift()!();
    await expect(chips(page).first()).toContainText("v1");

    // Error: a refused upload, its chip and what Send is waiting for.
    failNext = true;
    const denied = `${unique("denied")}.txt`;
    await dropFiles(page, form(page), [{ name: denied, text: "denied" }]);
    const failed = chips(page).filter({ hasText: denied });
    await expect(failed).toContainText("Failed: Storage is busy with other uploads. Wait a moment, then retry.");
    await expect(chat(page).getByText("Retry or remove the file that failed before sending.", { exact: true })).toBeVisible();
    await check(page, info, "error-upload");
    // The failure reason and Retry are shown in full.
    for (const part of [failed.locator("[data-chip-state]"), failed.getByRole("button", { name: `Retry ${denied}`, exact: true })]) expect(await fullyVisible(part)).toBe(true);
    await button(page, `Remove /uploads/${denied}`).click();
    await expect(composer(page)).toBeFocused();

    // Error: a send the server refuses keeps the message and says why.
    await page.route(MESSAGES_ROUTE, (route) =>
      route.request().method() === "POST" ? route.fulfill({ status: 500, json: { code: "internal", message: "Internal error", request_id: "e2e" } }) : route.fallback(),
    );
    await button(page, "Send").click();
    await expect(form(page).getByRole("alert")).toHaveText("Couldn't send: Internal error. Try again.");
    await check(page, info, "error-send");
    await page.unroute(MESSAGES_ROUTE);

    // Streaming: the run's events are held, so the reply stays live with Cancel beside Send.
    const streams: Route[] = [];
    await page.route(RUN_EVENTS_ROUTE, (route) => void streams.push(route));
    await composer(page).fill("Summarise everything");
    await composer(page).press("Enter");
    await expect(chat(page).getByTestId("live-run")).toBeVisible();
    await expect(button(page, "Cancel")).toBeVisible();
    await expect(button(page, "Send")).toBeVisible();
    await check(page, info, "streaming");
    await expectGrouping(page);
    // Let the stream through again (the client resumes from its cursor), then cancel the run.
    await page.unroute(RUN_EVENTS_ROUTE);
    await Promise.all(streams.map((r) => r.abort().catch(() => undefined)));
    await button(page, "Cancel").click();
    await expect(conversation(page).getByTestId("entry-interruption").last()).toContainText("You cancelled this run.");
  });
}

for (const where of ["280 px desktop pane", "320 px phone"] as const) {
  test(`the action row fits the ${where} when idle, running and cancelling`, async ({ page }, info) => {
    if (where === "320 px phone") await newChat(page, PHONE);
    else {
      await newChat(page, { width: 1000, height: 800 });
      await narrowestChatPane(page);
    }
    await composer(page).fill("A question");
    expect(await layoutProblems(page), "idle").toEqual([]);
    await expectGrouping(page);

    const streams: Route[] = [];
    await page.route(RUN_EVENTS_ROUTE, (route) => void streams.push(route));
    const cancels: Route[] = [];
    await page.route("**/api/v1/agent-runs/*/cancel", (route) => void cancels.push(route));
    await composer(page).fill(`Summarise everything ${unique("narrow")}`);
    await composer(page).press("Enter");
    await expect(chat(page).getByTestId("live-run")).toBeVisible();
    await composer(page).fill("Next question");
    await expect(button(page, "Cancel")).toBeVisible();
    expect(await layoutProblems(page), "running").toEqual([]);
    await expectGrouping(page);
    await chat(page).screenshot({ path: info.outputPath(`running-${where}.png`) });

    await button(page, "Cancel").click();
    await expect.poll(() => cancels.length).toBe(1);
    await expect(chat(page).getByTestId("live-state")).toHaveText("Cancelling…");
    await expect(button(page, "Cancel")).toBeDisabled();
    expect(await layoutProblems(page), "cancelling").toEqual([]);
    await expectGrouping(page);
    await chat(page).screenshot({ path: info.outputPath(`cancelling-${where}.png`) });

    await page.unroute("**/api/v1/agent-runs/*/cancel");
    await Promise.all(cancels.map((r) => r.fallback().catch(() => undefined)));
    await page.unroute(RUN_EVENTS_ROUTE);
    await Promise.all(streams.map((r) => r.abort().catch(() => undefined)));
    await expect(conversation(page).getByTestId("entry-interruption").last()).toContainText("You cancelled this run.");
  });
}

test("a short landscape pane with Threads open keeps the message and the action row in view with many chips and a pending upload", async ({ page }, info) => {
  await newChat(page, SHORT_LANDSCAPE);
  await expect(threads(page).getByRole("button", { name: "New chat", exact: true })).toBeVisible(); // Threads is expanded
  await page.route(FILES_ROUTE, async (route) => (route.request().method() === "POST" ? new Promise<void>(() => undefined) : route.fallback()));
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `${unique(`short-${i}`)}.txt`, text: `${i}` }));
  await composer(page).fill(`A question long enough to wrap ${"over several lines ".repeat(10)}`);
  await dropFiles(page, form(page), files);
  await expect(chips(page)).toHaveCount(10);
  await expect(chat(page).getByRole("progressbar", { name: `Uploading ${files[0]!.name}` })).toBeAttached();
  await composer(page).focus();
  for (const dark of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle("dark", on), dark);
    await chat(page).screenshot({ path: info.outputPath(`short-landscape-${dark ? "dark" : "light"}.png`) });
    expect(await layoutProblems(page), dark ? "dark" : "light").toEqual([]);
  }
  // The chip list scrolls rather than pushing the row out.
  const list = chat(page).getByRole("list", { name: "Referenced files", exact: true });
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // The list says it scrolls: "+N" counts the chips below and scrolls to the next one, which is then shown whole.
  const more = chat(page).getByRole("button", { name: /^Show \d+ more referenced files?$/ });
  await expect(more).toBeVisible();
  const before = Number((await more.textContent())!.replace("+", ""));
  expect(before).toBeGreaterThan(0);
  await more.click();
  await expect(more).not.toHaveText(`+${before}`);
  expect(await layoutProblems(page), "after +N").toEqual([]);
  // A chip reached with Tab scrolls fully into view.
  await chat(page).getByRole("button", { name: `Remove /uploads/${files[9]!.name}`, exact: true }).focus();
  expect(await fullyVisible(chips(page).filter({ hasText: files[9]!.name }))).toBe(true);
  expect(await layoutProblems(page), "after Tab").toEqual([]);
  // Send is disabled (uploads pending) but stays readable.
  await expect(button(page, "Send")).toBeDisabled();
  expect(Number(await button(page, "Send").evaluate((el) => getComputedStyle(el).opacity))).toBeGreaterThanOrEqual(0.75);
});
