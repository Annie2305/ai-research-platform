"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { libraryError, type Schemas, type LibraryItem } from "@/lib/library";
import { clearDraft, draftKey, readDraft, writeDraft } from "@/lib/drafts";
import { Button } from "@/components/ui/button";

type Input = Schemas["LibraryItemInput"];
/** The form as typed, including JSON text that doesn't parse yet and the last publish error. */
type AuthorDraft = { input: Input; resources: string; allowedTools: string; fixed: string; schema: string; timeout: string; error: string };
const fresh = (initial: Input): AuthorDraft => ({
  input: initial,
  resources: JSON.stringify(initial.kind === "skill" ? initial.text_resources ?? {} : {}, null, 2),
  allowedTools: initial.kind === "skill" ? (initial.allowed_tools ?? []).join(", ") : "",
  fixed: JSON.stringify(initial.kind === "tool" && initial.tool_kind === "preset" ? initial.fixed_arguments : {}, null, 2),
  schema: JSON.stringify(initial.kind === "tool" ? initial.input_schema : {}, null, 2),
  timeout: initial.kind === "tool" && initial.tool_kind === "script" && initial.timeout_s !== undefined ? String(initial.timeout_s) : "",
  error: "",
});
/** What the form authors: a skill, a prompt, a preset tool or a script tool (ticket 36). */
export type AuthorKind = "skill" | "prompt" | "bundle" | "preset" | "script";
export const authorKind = (input: Input): AuthorKind => input.kind === "tool" ? input.tool_kind : input.kind;
const kindLabel = (kind: AuthorKind) => kind === "preset" ? "preset tool" : kind === "script" ? "script tool" : kind;
/** One draft per workbench, edited item (or "new") and kind, so another item's form never picks it up. */
export const authorDraftKey = (workbenchId: string, kind: AuthorKind, itemId?: string) => draftKey(workbenchId, "library", "author", itemId ?? "new", kind);
export const libraryControl = "w-full rounded-md border bg-background px-3 py-2 text-sm";

export function LibraryAuthor({ workbenchId, initial, itemId, onSaved, onClose }: {
  workbenchId: string; initial: Input; itemId?: string; onSaved: (item: LibraryItem) => void; onClose: (kept: boolean) => void;
}) {
  const key = authorDraftKey(workbenchId, authorKind(initial), itemId);
  const [start] = useState(() => readDraft<AuthorDraft>(key) ?? fresh(initial));
  const [input, setInput] = useState(start.input);
  const [resources, setResources] = useState(start.resources);
  const [allowedTools, setAllowedTools] = useState(start.allowedTools);
  const [fixed, setFixed] = useState(start.fixed);
  const [schema, setSchema] = useState(start.schema);
  const [timeout, setTimeoutText] = useState(start.timeout ?? "");
  const [error, setError] = useState(start.error);
  const [busy, setBusy] = useState(false);
  const form: AuthorDraft = { input, resources, allowedTools, fixed, schema, timeout, error };
  const blank = fresh(initial);
  const dirty = JSON.stringify({ ...form, error: "" }) !== JSON.stringify(blank);
  const kept = dirty || !!error;
  const snapshot = JSON.stringify(form);
  // Closing the form or the dialog keeps the draft in memory; only publishing or Discard draft clears it.
  useEffect(() => { if (kept) writeDraft<AuthorDraft>(key, JSON.parse(snapshot)); else clearDraft(key); }, [key, kept, snapshot]);
  function discard() {
    clearDraft(key);
    setInput(blank.input); setResources(blank.resources); setAllowedTools(blank.allowedTools); setFixed(blank.fixed); setSchema(blank.schema); setTimeoutText(blank.timeout); setError("");
  }
  const object = (value: string, field: string) => {
    let result: unknown;
    try { result = JSON.parse(value); } catch { throw new Error(`${field} must be valid JSON.`); }
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(`${field} must be a JSON object.`);
    return result as Record<string, unknown>;
  };
  async function save() {
    setBusy(true); setError("");
    try {
      let value = input;
      if (input.kind === "tool" && input.tool_kind === "preset") value = { ...input, fixed_arguments: object(fixed, "Fixed arguments"), input_schema: object(schema, "Input schema") };
      if (input.kind === "tool" && input.tool_kind === "script") {
        const { timeout_s: _previous, ...rest } = input;
        const seconds = timeout.trim();
        if (seconds && !/^[1-9][0-9]*$/.test(seconds)) throw new Error("Timeout must be a whole number of seconds.");
        value = { ...rest, input_schema: object(schema, "Input schema"), ...(seconds ? { timeout_s: Number(seconds) } : {}) };
      }
      if (input.kind === "skill") {
        const textResources = object(resources, "Text resources");
        if (Object.values(textResources).some(x => typeof x !== "string")) throw new Error("Text resource values must be text.");
        value = { ...input, text_resources: textResources as Record<string, string>, allowed_tools: allowedTools.split(",").map(s => s.trim()).filter(Boolean) };
      }
      const saved = await (itemId ? api.versionLibraryItem(itemId, value) : api.createLibraryItem(workbenchId, value));
      clearDraft(key);
      onSaved(saved);
    } catch (e) { setError(libraryError(e)); }
    finally { setBusy(false); }
  }
  const field = (name: string, value: string, change: (value: string) => void, multiline = false) => <label className="block space-y-1">{name}{multiline
    // JSON is code: monospace, no spellcheck (HC-11).
    ? <textarea aria-label={name} className={name.endsWith("(JSON)") ? `${libraryControl} font-mono` : libraryControl} spellCheck={name.endsWith("(JSON)") ? false : undefined} rows={4} value={value} onChange={e => change(e.target.value)} />
    : <input aria-label={name} className={libraryControl} required value={value} onChange={e => change(e.target.value)} />}</label>;
  const kind = authorKind(input);
  return <form aria-label="Author Library item" className="space-y-3 rounded-lg border p-4" onSubmit={e => { e.preventDefault(); void save(); }}>
    <h3 className="font-semibold">{itemId ? "New version" : "Create"} {kindLabel(kind)}{dirty && <span className="font-normal text-muted-foreground"> · Unsaved draft</span>}</h3>
    <p className="text-xs text-muted-foreground">Publishing creates an immutable Library version. Enable it and save the configuration to use it in chat.</p>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <fieldset disabled={busy} className="space-y-3">
      {field("Name", input.name, name => setInput({ ...input, name }))}
      {field("Description", input.description, description => setInput({ ...input, description }))}
      {field("Version", input.version, version => setInput({ ...input, version }))}
      {input.kind === "skill" && <>
        {field("Skill body", input.body_md, body_md => setInput({ ...input, body_md }), true)}
        {field("Allowed tools (comma separated)", allowedTools, setAllowedTools, true)}
        {field("Text resources (JSON)", resources, setResources, true)}
      </>}
      {input.kind === "prompt" && <>
        <label className="block">Prompt kind<select aria-label="Prompt kind" className={libraryControl} value={input.prompt_kind} onChange={e => setInput({ ...input, prompt_kind: e.target.value as "message" | "system", variables: e.target.value === "message" ? [...new Set(Array.from(input.body.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g), match => match[1]!))] : [] })}><option value="message">Message</option><option value="system">System</option></select></label>
        {field("Prompt body", input.body, body => setInput({ ...input, body, variables: input.prompt_kind === "message" ? [...new Set(Array.from(body.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g), match => match[1]!))] : [] }), true)}
        <p className="text-xs text-muted-foreground">{input.prompt_kind === "message" ? "Use {{variable}} placeholders; the chat picker will ask for each value." : "System prompts do not have variables."}</p>
      </>}
      {input.kind === "tool" && input.tool_kind === "script" && <>
        <label className="block space-y-1">Python code<textarea aria-label="Python code" className={`${libraryControl} font-mono`} rows={12} spellCheck={false} value={input.code_text} onChange={e => setInput({ ...input, code_text: e.target.value })} /></label>
        {field("Input schema (JSON)", schema, setSchema, true)}
        <label className="block space-y-1">Timeout in seconds (optional)<input aria-label="Timeout in seconds" className={libraryControl} inputMode="numeric" value={timeout} onChange={e => setTimeoutText(e.target.value)} /></label>
        <p className="text-xs text-muted-foreground">The code runs in the Python sandbox like run_python, reading its arguments from /input/.platform/args.json. Mark a string property with &quot;x-platform-file&quot;: true to take a file version ID; that file is mounted read-only at /input/&lt;property name&gt;. Write results to /output/. The model supplies only the arguments, and this code always runs as written; if the code treats an argument as code, enabling the tool lets the model supply it. Patterns (regular expressions) aren&apos;t allowed in the schema.</p>
      </>}
      {input.kind === "tool" && input.tool_kind === "preset" && <>
        {field("Base tool ID", input.base_tool.tool_id, tool_id => setInput({ ...input, base_tool: { ...input.base_tool, tool_id } }))}
        {field("Base tool version", input.base_tool.version, version => setInput({ ...input, base_tool: { ...input.base_tool, version } }))}
        {field("Fixed arguments (JSON)", fixed, setFixed, true)}
        {field("Input schema (JSON)", schema, setSchema, true)}
        <p className="text-xs text-muted-foreground">Choose an approved builtin. The exposed schema must narrow its input and omit fixed arguments.</p>
      </>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit">Publish item</Button>
        <Button type="button" variant="outline" onClick={() => onClose(kept)}>Close form</Button>
        {kept && <Button type="button" variant="outline" onClick={discard}>Discard draft</Button>}
      </div>
    </fieldset>
  </form>;
}
