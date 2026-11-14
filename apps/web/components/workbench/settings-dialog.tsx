"use client";

import { useState } from "react";
import type { PlatformComponents } from "@arp/shared-types";
import { api, ApiRequestError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

type S = PlatformComponents["schemas"];
type Input = S["AgentConfigSnapshotInput"];
export function SettingsDialog({ workbenchId, owner }: { workbenchId: string; owner: boolean }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ current: S["AgentConfigVersion"]; history: S["AgentConfigVersion"][]; models: S["CatalogModel"][]; tools: S["ToolDefinition"][]; skills: S["Skill"][] } | null>(null);
  const [input, setInput] = useState<Input | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  async function load() {
    setBusy(true); setError(""); setProblems([]); setConflict(false); setSaved(false); setInput(null); setData(null);
    try {
      const [current, history, models, tools, skills] = await Promise.all([api.agentConfig(workbenchId).catch(e => { if (e instanceof ApiRequestError && e.status === 404) return { version: 0 } as S["AgentConfigVersion"]; throw e; }), api.agentConfigHistory(workbenchId), api.models(), api.tools(), api.skills()]);
      const snapshot = current.snapshot as Input | undefined;
      setInput(snapshot ? { model: { catalog_entry_id: snapshot.model.catalog_entry_id }, parameters: { ...snapshot.parameters }, tools: snapshot.tools.map(({ tool_id, version }) => ({ tool_id, version })), skills: snapshot.skills.map(({ skill_id, version }) => ({ skill_id, version })), limits: snapshot.limits, bundles: snapshot.bundles?.map(({ bundle_id, version }) => ({ bundle_id, version })), prompts: snapshot.prompts?.map(({ prompt_id, version }) => ({ prompt_id, version })) } : { model: { catalog_entry_id: models.find(m => m.status === "approved")?.id ?? "" }, parameters: {}, tools: [], skills: [] });
      setData({ current, history, models, tools, skills });
    } catch { setError("Couldn't load agent settings. Try reloading."); }
    finally { setBusy(false); }
  }
  const fieldErrors = (field: string) => problems.filter(p => p.startsWith(field)).map(p => <p key={p} role="alert" className="text-xs text-destructive">{p}</p>);
  async function save() {
    if (!input || !data || !owner) return;
    setBusy(true); setError(""); setProblems([]); setSaved(false);
    try {
      const current = await api.saveAgentConfig(workbenchId, data.current.version ?? 0, input);
      setData({ ...data, current, history: [current, ...data.history] }); setSaved(true);
    } catch (e) {
      if (e instanceof ApiRequestError) {
        setConflict(e.error.code === "version_conflict");
        const details = e.error.details as { problems?: string[] } | undefined;
        setProblems(details?.problems ?? []); setError(e.error.message);
      } else setError("Couldn't save settings. Try again.");
    } finally { setBusy(false); }
  }
  const control = "w-full rounded-md border bg-background px-3 py-2 text-sm";
  return <Dialog open={open} onOpenChange={value => { setOpen(value); if (value) void load(); }}>
    <Button variant="ghost" onClick={() => { setOpen(true); void load(); }}>Settings</Button>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>Settings</DialogTitle><DialogDescription>Agent configuration for this workbench. Appearance is controlled by the global Dark mode button.</DialogDescription></DialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {(conflict || (!data && !busy)) && <Button onClick={() => void load()}>Reload settings</Button>}
      {busy && <p role="status">Loading…</p>}
      {data && input && <form className="space-y-4" onSubmit={e => { e.preventDefault(); void save(); }}>
        <p className="text-sm">Current version: {data.current.version ?? 0}{!owner && " · Read-only"}</p>
        <fieldset disabled={!owner || busy || conflict} className="space-y-4">
          <label className="block space-y-1 text-sm">Model<select aria-label="Model" className={control} value={input.model.catalog_entry_id} onChange={e => setInput({ ...input, model: { catalog_entry_id: e.target.value } })}>
            {!data.models.some(m => m.status === "approved" && m.id === input.model.catalog_entry_id) && <option value={input.model.catalog_entry_id} disabled>Current model unavailable — choose an approved model</option>}
            {data.models.filter(m => m.status === "approved").map(m => <option key={m.id} value={m.id}>{m.provider_id} / {m.model_id} (revision {m.revision})</option>)}
          </select>{fieldErrors("model")}</label>
          <label className="block space-y-1 text-sm">Workbench prompt<textarea aria-label="Workbench prompt" className={control} rows={4} value={input.parameters.workbench_prompt ?? ""} onChange={e => setInput({ ...input, parameters: { ...input.parameters, workbench_prompt: e.target.value } })} />{fieldErrors("parameters.workbench_prompt")}</label>
          <label className="block space-y-1 text-sm">Maximum output tokens<input aria-label="Maximum output tokens" type="number" min={1} className={control} value={input.parameters.max_output_tokens ?? ""} onChange={e => setInput({ ...input, parameters: { ...input.parameters, max_output_tokens: e.target.value ? Number(e.target.value) : undefined } })} />{fieldErrors("parameters.max_output_tokens")}</label>
          <label className="block space-y-1 text-sm">Thinking level<select aria-label="Thinking level" className={control} value={input.parameters.thinking_level ?? ""} onChange={e => setInput({ ...input, parameters: { ...input.parameters, thinking_level: (e.target.value || undefined) as Input["parameters"]["thinking_level"] } })}><option value="">Model default</option>{["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(x => <option key={x}>{x}</option>)}</select>{fieldErrors("parameters.thinking_level")}</label>
          <fieldset><legend className="mb-2 text-sm font-medium">Tools</legend>{data.tools.map(t => <label key={`${t.tool_id}:${t.version}`} className="flex gap-2 py-1 text-sm"><input type="checkbox" disabled={t.status !== "approved"} checked={input.tools.some(x => x.tool_id === t.tool_id && x.version === t.version)} onChange={e => setInput({ ...input, tools: [...input.tools.filter(x => x.tool_id !== t.tool_id), ...(e.target.checked ? [{ tool_id: t.tool_id!, version: t.version! }] : [])] })} />{t.tool_id} · {t.version} — {t.description}</label>)}{input.tools.filter(t => !data.tools.some(x => x.tool_id === t.tool_id && x.version === t.version)).map(t => <p key={t.tool_id} className="text-sm">{t.tool_id} · {t.version} (currently enabled; unavailable in catalogue)</p>)}{fieldErrors("tools")}</fieldset>
          <fieldset><legend className="mb-2 text-sm font-medium">Skills</legend>{data.skills.length === 0 && <p className="text-sm text-muted-foreground">No skills available.</p>}{data.skills.map(s => <label key={`${s.skill_id}:${s.version}`} className="flex gap-2 py-1 text-sm"><input type="checkbox" disabled={s.status !== "approved"} checked={input.skills.some(x => x.skill_id === s.skill_id && x.version === s.version)} onChange={e => setInput({ ...input, skills: [...input.skills.filter(x => x.skill_id !== s.skill_id), ...(e.target.checked ? [{ skill_id: s.skill_id!, version: s.version! }] : [])] })} />{s.name ?? s.skill_id} · {s.version} — {s.description}</label>)}{input.skills.filter(t => !data.skills.some(x => x.skill_id === t.skill_id && x.version === t.version)).map(t => <p key={t.skill_id} className="text-sm">{t.skill_id} · {t.version} (currently enabled; unavailable in catalogue)</p>)}{fieldErrors("skills")}</fieldset>
        </fieldset>
        {owner && <Button type="submit" disabled={busy || conflict || !input.model.catalog_entry_id}>Save new version</Button>}
        {saved && <p role="status">Configuration saved.</p>}
        <section aria-label="Version history"><h3 className="text-sm font-semibold">Version history</h3><ol className="mt-2 space-y-2 text-xs text-muted-foreground">{data.history.map(v => <li key={v.id}>Version {v.version} · {v.created_at}</li>)}</ol></section>
      </form>}
    </DialogContent>
  </Dialog>;
}
