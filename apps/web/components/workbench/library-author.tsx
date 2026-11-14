"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { libraryError, type Schemas, type LibraryItem } from "@/lib/library";
import { Button } from "@/components/ui/button";

type Input = Schemas["LibraryItemInput"];
export const libraryControl = "w-full rounded-md border bg-background px-3 py-2 text-sm";

export function LibraryAuthor({ workbenchId, initial, itemId, onSaved, onCancel }: {
  workbenchId: string; initial: Input; itemId?: string; onSaved: (item: LibraryItem) => void; onCancel: () => void;
}) {
  const [input, setInput] = useState(initial);
  const [resources, setResources] = useState(JSON.stringify(initial.kind === "skill" ? initial.text_resources ?? {} : {}, null, 2));
  const [allowedTools, setAllowedTools] = useState(initial.kind === "skill" ? (initial.allowed_tools ?? []).join(", ") : "");
  const [fixed, setFixed] = useState(JSON.stringify(initial.kind === "tool" ? initial.fixed_arguments : {}, null, 2));
  const [schema, setSchema] = useState(JSON.stringify(initial.kind === "tool" ? initial.input_schema : {}, null, 2));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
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
      if (input.kind === "tool") value = { ...input, fixed_arguments: object(fixed, "Fixed arguments"), input_schema: object(schema, "Input schema") };
      if (input.kind === "skill") {
        const textResources = object(resources, "Text resources");
        if (Object.values(textResources).some(x => typeof x !== "string")) throw new Error("Text resource values must be text.");
        value = { ...input, text_resources: textResources as Record<string, string>, allowed_tools: allowedTools.split(",").map(s => s.trim()).filter(Boolean) };
      }
      onSaved(await (itemId ? api.versionLibraryItem(itemId, value) : api.createLibraryItem(workbenchId, value)));
    } catch (e) { setError(libraryError(e)); }
    finally { setBusy(false); }
  }
  const field = (name: string, value: string, change: (value: string) => void, multiline = false) => <label className="block space-y-1">{name}{multiline
    ? <textarea aria-label={name} className={libraryControl} rows={4} value={value} onChange={e => change(e.target.value)} />
    : <input aria-label={name} className={libraryControl} required value={value} onChange={e => change(e.target.value)} />}</label>;
  return <form aria-label="Author Library item" className="space-y-3 rounded-lg border p-4" onSubmit={e => { e.preventDefault(); void save(); }}>
    <h3 className="font-semibold">{itemId ? "New version" : "Create"} {input.kind === "tool" ? "preset tool" : input.kind}</h3>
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
      {input.kind === "tool" && <>
        {field("Base tool ID", input.base_tool.tool_id, tool_id => setInput({ ...input, base_tool: { ...input.base_tool, tool_id } }))}
        {field("Base tool version", input.base_tool.version, version => setInput({ ...input, base_tool: { ...input.base_tool, version } }))}
        {field("Fixed arguments (JSON)", fixed, setFixed, true)}
        {field("Input schema (JSON)", schema, setSchema, true)}
        <p className="text-xs text-muted-foreground">Choose an approved builtin. The exposed schema must narrow its input and omit fixed arguments.</p>
      </>}
      <div className="flex gap-2"><Button type="submit">Publish item</Button><Button type="button" variant="outline" onClick={onCancel}>Cancel authoring</Button></div>
    </fieldset>
  </form>;
}
