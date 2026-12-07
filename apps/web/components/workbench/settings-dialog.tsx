"use client";

import { useCallback, useEffect, useState } from "react";
import type { PlatformComponents } from "@arp/shared-types";
import { ChevronDown } from "lucide-react";
import { formatDateTime } from "@/lib/format";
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
export function SettingsDialog({ workbenchId, owner, open, onOpenChange, onCloseAutoFocus }: { workbenchId: string; owner: boolean; open: boolean; onOpenChange: (open: boolean) => void; onCloseAutoFocus?: (event: Event) => void }) {
  const key = draftKey(workbenchId, "settings");
  const [data, setData] = useState<Loaded | null>(null);
  const [input, setInput] = useState<Input | null>(null);
  const [baseline, setBaseline] = useState<Input | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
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
    setAdvancedOpen(false);
    const kept = readDraft<SettingsDraft>(key);
    if (!kept) { void load(); return; }
    setAdvancedOpen(kept.problems.some(p => p.startsWith("parameters.max_output_tokens") || p.startsWith("parameters.thinking_level")));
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
      clearDraft(key);
    } catch (e) {
      if (e instanceof ApiRequestError) {
        setConflict(e.error.code === "version_conflict");
        const details = e.error.details as { problems?: string[] } | undefined;
        const nextProblems = details?.problems ?? [];
        setProblems(nextProblems); setError(e.error.message);
        if (nextProblems.some(p => p.startsWith("parameters.max_output_tokens") || p.startsWith("parameters.thinking_level"))) setAdvancedOpen(true);
      } else setError("Couldn't save settings. Try again.");
    } finally { setBusy(false); }
  }
  const control = "w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive";
  const hasProblems = (field: string) => problems.some(p => p.startsWith(field));
  const status = busy ? (data ? "Saving settings…" : "Loading settings…") : saved ? "Settings saved." : "";
  const state = !owner ? "Read-only. An owner can change these settings." : dirty ? "Unsaved changes" : (data?.current.version ?? 0) === 0 ? "Not saved yet" : "All changes saved";
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="configuration-panel flex flex-col overflow-hidden sm:max-w-2xl" onCloseAutoFocus={onCloseAutoFocus}>
      <DialogHeader className="shrink-0 border-b pb-4 pr-8">
        <DialogTitle>Settings</DialogTitle>
        <DialogDescription>Choose a model and give it guidance for this workbench.</DialogDescription>
      </DialogHeader>
      <div className="configuration-scroll min-h-0 flex-1 overflow-y-auto pr-1">
        {data && input && <form id="workbench-settings" className="space-y-6" onSubmit={e => { e.preventDefault(); void save(); }}>
          <fieldset disabled={!owner || busy || conflict} className="space-y-6">
            <div className="space-y-2">
              <label htmlFor="settings-model" className="block text-sm font-semibold">Model</label>
              <p id="settings-model-hint" className="text-xs text-muted-foreground">The model used for new responses in this workbench.</p>
              <select id="settings-model" aria-describedby="settings-model-hint" aria-invalid={hasProblems("model") || undefined} className={control} value={input.model.catalog_entry_id} onChange={e => { setSaved(false); setInput({ ...input, model: { catalog_entry_id: e.target.value } }); }}>
                {!data.models.some(m => m.status === "approved" && m.id === input.model.catalog_entry_id) && <option value={input.model.catalog_entry_id} disabled>Choose an available model</option>}
                {data.models.filter(m => m.status === "approved").map(m => <option key={m.id} value={m.id}>{m.provider_id} / {m.model_id}</option>)}
              </select>
              {fieldErrors("model")}
            </div>
            <div className="space-y-2">
              <label htmlFor="settings-instructions" className="block text-sm font-semibold">Instructions</label>
              <p id="settings-instructions-hint" className="text-xs text-muted-foreground">Set preferred units, terminology or reporting style for this workbench.</p>
              <textarea id="settings-instructions" aria-describedby="settings-instructions-hint" aria-invalid={hasProblems("parameters.workbench_prompt") || undefined} className={`${control} min-h-32 resize-y`} rows={4} placeholder="For example: use SI units, state assumptions and include sources." value={input.parameters.workbench_prompt ?? ""} onChange={e => { setSaved(false); setInput({ ...input, parameters: { ...input.parameters, workbench_prompt: e.target.value } }); }} />
              {fieldErrors("parameters.workbench_prompt")}
            </div>
            <details open={advancedOpen} onToggle={e => setAdvancedOpen(e.currentTarget.open)} className="group border-t pt-4">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-lg text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                Advanced response settings<ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" aria-hidden />
              </summary>
              <div className="mt-4 space-y-4">
                <p className="text-xs text-muted-foreground">Optional controls. Use the model defaults for everyday work.</p>
                <div className="space-y-2">
                  <label htmlFor="settings-response-limit" className="block text-sm font-semibold">Response limit (tokens)</label>
                  <p id="settings-response-limit-hint" className="text-xs text-muted-foreground">Caps how much the model can generate in one response. Tokens are pieces of text, not words. Leave blank to use the model default.</p>
                  <input id="settings-response-limit" aria-describedby="settings-response-limit-hint" aria-invalid={hasProblems("parameters.max_output_tokens") || undefined} type="number" min={1} step={1} className={control} placeholder="Model default" value={input.parameters.max_output_tokens ?? ""} onChange={e => { setSaved(false); setInput({ ...input, parameters: { ...input.parameters, max_output_tokens: e.target.value ? Number(e.target.value) : undefined } }); }} />
                  {fieldErrors("parameters.max_output_tokens")}
                </div>
                <div className="space-y-2">
                  <label htmlFor="settings-reasoning" className="block text-sm font-semibold">Reasoning effort</label>
                  <p id="settings-reasoning-hint" className="text-xs text-muted-foreground">Higher effort can take more time. Available levels depend on the model.</p>
                  <select id="settings-reasoning" aria-describedby="settings-reasoning-hint" aria-invalid={hasProblems("parameters.thinking_level") || undefined} className={control} value={input.parameters.thinking_level ?? ""} onChange={e => { setSaved(false); setInput({ ...input, parameters: { ...input.parameters, thinking_level: (e.target.value || undefined) as Input["parameters"]["thinking_level"] } }); }}>
                    <option value="">Model default</option>
                    {Object.entries({ off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Very high", max: "Maximum" }).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                  {fieldErrors("parameters.thinking_level")}
                </div>
              </div>
            </details>
          </fieldset>
          <details className="group border-t pt-4">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-lg text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              Saved changes<ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" aria-hidden />
            </summary>
            <section aria-label="Saved changes" className="mt-4 space-y-3 text-xs text-muted-foreground">
              <p>Each save creates a numbered revision of the workbench setup. This includes changes in Settings and Library. Past runs keep the setup they used, so results can be traced back to it.</p>
              {data.history.length ? <ol className="divide-y divide-border tabular-nums">{data.history.map(v => <li key={v.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"><span>Revision {v.version}</span>{v.created_at && <time dateTime={v.created_at}>{formatDateTime(v.created_at)}</time>}</li>)}</ol> : <p>No saved changes yet.</p>}
            </section>
          </details>
        </form>}
      </div>
      <footer aria-label="Settings save" className="shrink-0 space-y-2 border-t pt-3 text-sm">
        {status && <p role="status">{status}</p>}
        {error && <p role="alert" className="max-h-24 overflow-y-auto text-destructive">{conflict ? "These settings changed elsewhere. Reload to use the latest saved setup." : error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          {data && <p id="settings-save-state" className="text-xs text-muted-foreground">{state}</p>}
          <div className="flex flex-wrap gap-2">
            {(conflict || (!data && !busy)) && <Button variant="outline" onClick={discard}>Reload settings</Button>}
            {owner && data && input && <>
              {dirty && !conflict && <Button type="button" variant="outline" disabled={busy} onClick={discard}>Discard changes</Button>}
              <Button type="submit" form="workbench-settings" aria-describedby="settings-save-state" disabled={busy || conflict || (!dirty && (data.current.version ?? 0) > 0) || !input.model.catalog_entry_id}>Save changes</Button>
            </>}
          </div>
        </div>
      </footer>
    </DialogContent>
  </Dialog>;
}
