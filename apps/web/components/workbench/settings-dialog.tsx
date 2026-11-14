"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PlatformComponents } from "@arp/shared-types";
import { api, ApiRequestError } from "@/lib/api";
import { snapshotInput } from "@/lib/library";
import { clearDraft, draftKey, readDraft, writeDraft } from "@/lib/drafts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

type S = PlatformComponents["schemas"];
type Input = S["AgentConfigSnapshotInput"];
type Loaded = { current: S["AgentConfigVersion"]; history: S["AgentConfigVersion"][]; models: S["CatalogModel"][] };
/** An unsaved edit with the version it was based on, so a save still sends that version's If-Match. */
type SettingsDraft = { data: Loaded; input: Input; baseline: Input; error: string; problems: string[]; conflict: boolean };
/** Opened from the shell's Settings action; `onCloseAutoFocus` returns focus to whatever opened it (there is no DialogTrigger). */
export function SettingsDialog({ workbenchId, owner, open, onOpenChange, onOpenLibrary, onCloseAutoFocus }: { workbenchId: string; owner: boolean; open: boolean; onOpenChange: (open: boolean) => void; onOpenLibrary: () => void; onCloseAutoFocus?: (event: Event) => void }) {
  const key = draftKey(workbenchId, "settings");
  const [data, setData] = useState<Loaded | null>(null);
  const [input, setInput] = useState<Input | null>(null);
  const [baseline, setBaseline] = useState<Input | null>(null);
  const switchingToLibrary = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const load = useCallback(async () => {
    setBusy(true); setError(""); setProblems([]); setConflict(false); setSaved(false); setInput(null); setData(null);
    try {
      const [current, history, models] = await Promise.all([api.agentConfig(workbenchId).catch(e => { if (e instanceof ApiRequestError && e.status === 404) return { version: 0 } as S["AgentConfigVersion"]; throw e; }), api.agentConfigHistory(workbenchId), api.models()]);
      const snapshot = current.snapshot as Input | undefined;
      const next = snapshot ? snapshotInput(snapshot) : { model: { catalog_entry_id: models.find(m => m.status === "approved")?.id ?? "" }, parameters: {}, tools: [], skills: [] };
      setInput(next); setBaseline(next);
      setData({ current, history, models });
    } catch { setError("Couldn't load agent settings. Try reloading."); }
    finally { setBusy(false); }
  }, [workbenchId]);
  // Every dismissal (Close, Escape, outside click) keeps an unsaved draft; reopening restores it instead of reloading.
  useEffect(() => {
    if (!open) return;
    switchingToLibrary.current = false;
    const kept = readDraft<SettingsDraft>(key);
    if (!kept) { void load(); return; }
    setData(kept.data); setInput(kept.input); setBaseline(kept.baseline); setError(kept.error); setProblems(kept.problems); setConflict(kept.conflict); setSaved(false); setBusy(false);
  }, [open, load, key]);
  const dirty = !!input && JSON.stringify(input) !== JSON.stringify(baseline);
  useEffect(() => {
    if (!data || !input || !baseline) return;
    if (dirty) writeDraft<SettingsDraft>(key, { data, input, baseline, error, problems, conflict });
    else clearDraft(key);
  }, [key, data, input, baseline, dirty, error, problems, conflict]);
  function discard() { clearDraft(key); void load(); }
  const fieldErrors = (field: string) => problems.filter(p => p.startsWith(field)).map(p => <p key={p} role="alert" className="text-xs text-destructive">{p}</p>);
  async function save() {
    if (!input || !data || !owner) return;
    setBusy(true); setError(""); setProblems([]); setSaved(false);
    try {
      const current = await api.saveAgentConfig(workbenchId, data.current.version ?? 0, input);
      setData({ ...data, current, history: [current, ...data.history] }); setBaseline(input); setSaved(true);
    } catch (e) {
      if (e instanceof ApiRequestError) {
        setConflict(e.error.code === "version_conflict");
        const details = e.error.details as { problems?: string[] } | undefined;
        setProblems(details?.problems ?? []); setError(e.error.message);
      } else setError("Couldn't save settings. Try again.");
    } finally { setBusy(false); }
  }
  const control = "w-full rounded-md border bg-background px-3 py-2 text-sm";
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="configuration-panel flex flex-col overflow-hidden sm:max-w-2xl" onCloseAutoFocus={event => { if (switchingToLibrary.current) event.preventDefault(); else onCloseAutoFocus?.(event); }}>
      <DialogHeader className="shrink-0 border-b pb-4 pr-8"><DialogTitle>Settings</DialogTitle><DialogDescription>Model, instructions and response preferences for this workbench.</DialogDescription></DialogHeader>
      <div className="configuration-scroll min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {(conflict || (!data && !busy)) && <Button onClick={discard}>Reload settings</Button>}
      {busy && <p role="status">Loading…</p>}
      {data && input && <form className="space-y-4" onSubmit={e => { e.preventDefault(); void save(); }}>
        <p className="text-sm">Current version: {data.current.version ?? 0}{dirty && " · Unsaved draft"}{!owner && " · Read-only"}</p>
        <fieldset disabled={!owner || busy || conflict} className="space-y-4">
          <label className="block space-y-1 text-sm">Model<select aria-label="Model" className={control} value={input.model.catalog_entry_id} onChange={e => setInput({ ...input, model: { catalog_entry_id: e.target.value } })}>
            {!data.models.some(m => m.status === "approved" && m.id === input.model.catalog_entry_id) && <option value={input.model.catalog_entry_id} disabled>Current model unavailable — choose an approved model</option>}
            {data.models.filter(m => m.status === "approved").map(m => <option key={m.id} value={m.id}>{m.provider_id} / {m.model_id} (revision {m.revision})</option>)}
          </select>{fieldErrors("model")}</label>
          <label className="block space-y-1 text-sm">Workbench prompt<textarea aria-label="Workbench prompt" className={control} rows={4} value={input.parameters.workbench_prompt ?? ""} onChange={e => setInput({ ...input, parameters: { ...input.parameters, workbench_prompt: e.target.value } })} />{fieldErrors("parameters.workbench_prompt")}</label>
          <label className="block space-y-1 text-sm">Maximum output tokens<input aria-label="Maximum output tokens" type="number" min={1} className={control} value={input.parameters.max_output_tokens ?? ""} onChange={e => setInput({ ...input, parameters: { ...input.parameters, max_output_tokens: e.target.value ? Number(e.target.value) : undefined } })} />{fieldErrors("parameters.max_output_tokens")}</label>
          <label className="block space-y-1 text-sm">Thinking level<select aria-label="Thinking level" className={control} value={input.parameters.thinking_level ?? ""} onChange={e => setInput({ ...input, parameters: { ...input.parameters, thinking_level: (e.target.value || undefined) as Input["parameters"]["thinking_level"] } })}><option value="">Model default</option>{["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(x => <option key={x}>{x}</option>)}</select>{fieldErrors("parameters.thinking_level")}</label>
        </fieldset>
        <section aria-label="Library configuration" className="space-y-2 rounded-lg border bg-muted/30 p-4">
          <h3 className="font-medium">Skills, tools and prompts</h3>
          <p className="text-sm text-muted-foreground">{input.skills.length} skills · {input.tools.length} tools · {input.prompts?.length ?? 0} prompts enabled. Manage reusable items and bundles in the Library.</p>
          {fieldErrors("tools")}{fieldErrors("skills")}{fieldErrors("prompts")}{fieldErrors("bundles")}
          <Button type="button" variant="outline" disabled={busy || dirty} onClick={() => { switchingToLibrary.current = true; onOpenLibrary(); }}>Manage in Library</Button>
          <p className="text-xs text-muted-foreground">Save any settings changes before switching.</p>
        </section>
        {owner && <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || conflict || !input.model.catalog_entry_id}>Save new version</Button>
          {dirty && !conflict && <Button type="button" variant="outline" disabled={busy} onClick={discard}>Discard draft and reload</Button>}
        </div>}
        {saved && <p role="status">Configuration saved.</p>}
        <section aria-label="Version history"><h3 className="text-sm font-semibold">Version history</h3><ol className="mt-2 space-y-2 text-xs text-muted-foreground">{data.history.map(v => <li key={v.id}>Version {v.version} · {v.created_at}</li>)}</ol></section>
      </form>}
      </div>
    </DialogContent>
  </Dialog>;
}
