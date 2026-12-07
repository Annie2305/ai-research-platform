"use client";

import { useRef, useState } from "react";
import { TextQuote } from "lucide-react";
import { api, ApiRequestError } from "@/lib/api";
import { libraryError, type Schemas } from "@/lib/library";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { libraryControl } from "@/components/workbench/library-author";

type Prompt = Schemas["LibraryPromptVersion"];
export function PromptPicker({ workbenchId, onInsert }: { workbenchId: string; onInsert: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [selected, setSelected] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** The opener: the dialog has no DialogTrigger, so focus is put back on it when the dialog closes (HC-02). */
  const opener = useRef<HTMLButtonElement>(null);
  async function load() {
    setBusy(true); setError(""); setPrompts([]); setSelected(""); setValues({});
    try {
      const config = await api.agentConfig(workbenchId).catch(e => { if (e instanceof ApiRequestError && e.status === 404) return null; throw e; });
      if (!config?.snapshot?.prompts?.length) return;
      const page = await api.library(workbenchId);
      setPrompts(page.items.filter((item): item is Prompt => item.kind === "prompt" && item.prompt_kind === "message" && item.status === "approved" && !!config.snapshot?.prompts?.some(p => p.prompt_id === item.item_id && p.version === item.version)));
    } catch (e) { setError(libraryError(e)); }
    finally { setBusy(false); }
  }
  const prompt = prompts.find(p => `${p.item_id}:${p.version}` === selected);
  return <Dialog open={open} onOpenChange={value => { setOpen(value); if (value) void load(); }}>
    <Button ref={opener} type="button" variant="ghost" size="icon-sm" aria-label="Insert prompt" title="Insert a message prompt" onClick={() => { setOpen(true); void load(); }}><TextQuote aria-hidden /></Button>
    <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg" onCloseAutoFocus={e => { e.preventDefault(); opener.current?.focus(); }}>
      <DialogHeader><DialogTitle>Insert message prompt</DialogTitle><DialogDescription>Choose a message prompt enabled in the saved configuration and fill its variables.</DialogDescription></DialogHeader>
      {busy && <p role="status">Loading prompts…</p>}
      {error && <><p role="alert">{error}</p><Button type="button" onClick={() => void load()}>Reload prompts</Button></>}
      {!busy && !error && !prompts.length && <p>No message prompts enabled. Ask an owner to enable one in the Library.</p>}
      {!!prompts.length && <label>Message prompt<select aria-label="Message prompt" className={libraryControl} value={selected} onChange={e => { setSelected(e.target.value); setValues({}); }}><option value="">Choose a prompt</option>{prompts.map(p => <option key={`${p.item_id}:${p.version}`} value={`${p.item_id}:${p.version}`}>{p.name} · {p.version}</option>)}</select></label>}
      {prompt && <>
        <p className="whitespace-pre-wrap text-sm">{prompt.body}</p>
        {prompt.variables.map(variable => <label key={variable}>{variable}<input aria-label={`Variable ${variable}`} className={libraryControl} value={values[variable] ?? ""} onChange={e => setValues(previous => ({ ...previous, [variable]: e.target.value }))} /></label>)}
        <Button type="button" disabled={prompt.variables.some(v => !values[v]?.trim())} onClick={() => {
          // A callback keeps dollar signs and placeholder-like text in values literal.
          onInsert(prompt.body.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name: string) => values[name] ?? "")); setOpen(false);
        }}>Insert into message</Button>
      </>}
    </DialogContent>
  </Dialog>;
}
