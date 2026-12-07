"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiRequestError } from "@/lib/api";
import { itemEnabled, itemInput, libraryError, snapshotInput, toggleItem, type LibraryItem, type LibraryConfig, type Schemas, type SnapshotInput } from "@/lib/library";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { clearDraft, draftKey, readDraft, writeDraft } from "@/lib/drafts";
import { LibraryAuthor, authorDraftKey, authorKind, libraryControl } from "./library-author";

type Config = LibraryConfig;
type Author = { input: Schemas["LibraryItemInput"]; itemId?: string };
type Review = { before: SnapshotInput; after: SnapshotInput; name: string };
/** An unsaved snapshot draft with the configuration it was based on, so a save still sends that version's If-Match. */
type LibraryDraft = { items: LibraryItem[]; config: Config | null; models: Schemas["CatalogModel"][]; updates: Schemas["BundleUpdates"]["items"]; draft: SnapshotInput; review: Review | null; dirty: boolean; error: string; problems: string[]; conflict: boolean };
const savedNotice = "Configuration saved.";
/** The starting point of a new script tool (ticket 36): one file parameter, its arguments read from args.json. */
const SCRIPT_SCHEMA_TEMPLATE = { type: "object", additionalProperties: false, required: ["data"], properties: { data: { type: "string", "x-platform-file": true, description: "The CSV file to summarise." } } };
const SCRIPT_TEMPLATE = `import json
import pandas as pd

args = json.load(open("/input/.platform/args.json"))
df = pd.read_csv("/input/data")
df.describe().to_csv("/output/summary.csv")
print("summarised", len(df), "rows")
`;
const sections = [{ kind: "bundle", name: "Bundles" }, { kind: "skill", name: "Skills" }, { kind: "tool", name: "Tools" }, { kind: "prompt", name: "Prompts" }] as const;

/** Opened from the shell's Library action; `onCloseAutoFocus` returns focus to whatever opened it (there is no DialogTrigger). */
export function LibraryDialog({ workbenchId, role, onSaved, open, onOpenChange, onCloseAutoFocus }: { workbenchId: string; role?: string; onSaved: () => void; open: boolean; onOpenChange: (open: boolean) => void; onCloseAutoFocus?: (event: Event) => void }) {
  const owner = role === "owner";
  const canAuthor = owner || role === "editor";
  const key = draftKey(workbenchId, "library");
  const authorKey = draftKey(workbenchId, "library", "open-author");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [config, setConfig] = useState<Config | null>(null);
  const [models, setModels] = useState<Schemas["CatalogModel"][]>([]);
  const [updates, setUpdates] = useState<Schemas["BundleUpdates"]["items"]>([]);
  const [draft, setDraft] = useState<SnapshotInput | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [author, setAuthor] = useState<Author | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState("");
  const [itemError, setItemError] = useState<{ key: string; text: string } | null>(null);
  const load = useCallback(async () => {
    setBusy(true); setDraft(null); setError(""); setProblems([]); setConflict(false); setReview(null); setDirty(false); setNotice(""); setItemError(null);
    try {
      const [page, current, catalogue] = await Promise.all([
        api.library(workbenchId),
        api.agentConfig(workbenchId).catch(e => { if (e instanceof ApiRequestError && e.status === 404) return null; throw e; }),
        api.models(),
      ]);
      const bundleUpdates = current ? await api.bundleUpdates(workbenchId) : { items: [] };
      setItems(page.items); setConfig(current); setModels(catalogue); setUpdates(bundleUpdates.items);
      setDraft(current?.snapshot ? snapshotInput(current.snapshot) : { model: { catalog_entry_id: catalogue.find(m => m.status === "approved")?.id ?? "" }, parameters: {}, tools: [], skills: [], prompts: [], bundles: [] });
    } catch (e) { setError(libraryError(e)); }
    finally { setBusy(false); }
  }, [workbenchId]);
  // Every dismissal keeps the snapshot draft, a pending bundle review and the open author form; reopening restores them.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setAuthor(readDraft<Author>(authorKey) ?? null);
    const kept = readDraft<LibraryDraft>(key);
    if (!kept) { void load(); return; }
    setItems(kept.items); setConfig(kept.config); setModels(kept.models); setUpdates(kept.updates); setDraft(kept.draft); setReview(kept.review);
    setDirty(kept.dirty); setError(kept.error); setProblems(kept.problems); setConflict(kept.conflict); setNotice(""); setItemError(null); setBusy(false);
  }, [open, load, key, authorKey]);
  useEffect(() => {
    if (!draft) return;
    if (dirty || review) writeDraft<LibraryDraft>(key, { items, config, models, updates, draft, review, dirty, error, problems, conflict });
    else clearDraft(key);
  }, [key, items, config, models, updates, draft, review, dirty, error, problems, conflict]);
  function discard() { clearDraft(key); void load(); }
  function openAuthor(next: Author | null) {
    setAuthor(next);
    if (next) writeDraft(authorKey, next); else clearDraft(authorKey);
  }
  async function apply(item: LibraryItem) {
    if (!draft || !owner) return;
    setBusy(true); setItemError(null); setNotice("");
    try {
      const result = await api.applyBundle(workbenchId, item.item_id, item.version, draft);
      // Keep the version loaded with our draft: applying must never silently rebase stale edits.
      setReview({ before: draft, after: result.draft, name: `${item.name} · ${item.version}` });
    } catch (e) { setItemError({ key: `${item.item_id}:${item.version}`, text: libraryError(e) }); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!draft || !owner) return;
    setBusy(true); setSaving(true); setError(""); setProblems([]); setNotice("");
    try {
      const saved = await api.saveAgentConfig(workbenchId, config?.version ?? 0, draft);
      setConfig(saved); setDraft(snapshotInput(saved.snapshot!)); setDirty(false); setNotice(savedNotice);
      onSaved(); setUpdates((await api.bundleUpdates(workbenchId)).items);
    } catch (e) {
      setError(libraryError(e));
      if (e instanceof ApiRequestError) {
        setConflict(e.error.code === "version_conflict");
        setProblems((e.error.details as { problems?: string[] } | undefined)?.problems ?? []);
      }
    } finally { setBusy(false); setSaving(false); }
  }
  async function fork(item: LibraryItem) {
    setBusy(true); setItemError(null);
    try {
      const forked = await api.forkLibraryItem(workbenchId, item.item_id, item.version);
      setItems(await api.library(workbenchId).then(page => page.items));
      setNotice(`Forked ${item.name} at ${forked.version}. The original is unchanged.`);
      const input = itemInput(forked);
      if (input) openAuthor({ input: { ...input, version: "1.0.1" }, itemId: forked.item_id });
    } catch (e) { setItemError({ key: `${item.item_id}:${item.version}`, text: libraryError(e) }); }
    finally { setBusy(false); }
  }
  function create(kind: "skill" | "prompt" | "tool" | "script") {
    const common = { name: "", description: "", version: "1.0.0" };
    const base = items.find(i => i.kind === "tool" && i.tool_kind === "builtin" && i.status === "approved");
    openAuthor({ input: kind === "skill" ? { ...common, kind, body_md: "", allowed_tools: [], text_resources: {} }
      : kind === "prompt" ? { ...common, kind, prompt_kind: "message", body: "", variables: [] }
      : kind === "script" ? { ...common, kind: "tool", tool_kind: "script", code_text: SCRIPT_TEMPLATE, input_schema: SCRIPT_SCHEMA_TEMPLATE }
      : { ...common, kind, tool_kind: "preset", base_tool: { tool_id: base?.item_id ?? "", version: base?.version ?? "1.0.0" }, fixed_arguments: {}, input_schema: base?.kind === "tool" ? base.input_schema : { type: "object", additionalProperties: false, properties: {} } } });
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="configuration-panel flex flex-col overflow-hidden sm:max-w-4xl" onCloseAutoFocus={onCloseAutoFocus}>
      <DialogHeader className="shrink-0 border-b pb-4 pr-8"><DialogTitle>Library</DialogTitle><DialogDescription>Discover, author and enable reusable items. Save your configuration to make them available in chat.</DialogDescription></DialogHeader>
      <div className="shrink-0 space-y-3">
        <input aria-label="Search Library" type="search" placeholder="Find a bundle, skill, tool or prompt…" className={libraryControl} value={query} onChange={e => setQuery(e.target.value)} />
        <nav aria-label="Library sections" className="flex flex-wrap gap-1">{sections.map(section => <a key={section.kind} href={`#library-${section.kind}`} className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">{section.name}</a>)}</nav>
      </div>
      <div className="configuration-scroll min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
      {draft && <>
        {query.trim() && <p role="status">{items.filter(i => `${i.name} ${i.description} ${i.version} ${i.scope}`.toLowerCase().includes(query.toLowerCase().trim())).length} matching items</p>}
        {owner && !config && <label>Initial model<select aria-label="Draft model" className={libraryControl} disabled={busy || conflict || !!review} value={draft.model.catalog_entry_id} onChange={e => { setDraft({ ...draft, model: { catalog_entry_id: e.target.value } }); setDirty(true); }}>
          {!models.some(m => m.status === "approved" && m.id === draft.model.catalog_entry_id) && <option value={draft.model.catalog_entry_id}>Choose an approved model</option>}
          {models.filter(m => m.status === "approved").map(m => <option key={m.id} value={m.id}>{m.provider_id} / {m.model_id}</option>)}
        </select></label>}
        {!!config?.snapshot?.bundles?.length && <section aria-label="Saved bundle provenance" className="rounded-lg border p-3"><h3 className="text-base font-semibold">Saved bundle provenance</h3>{config.snapshot.bundles.map(ref => {
          const item = items.find(i => i.item_id === ref.bundle_id && i.version === ref.version);
          const update = updates.find(u => u.bundle_id === ref.bundle_id);
          return <p key={ref.bundle_id}>{item?.name ?? ref.bundle_id} · {ref.version}{ref.customised && " · customised"}{update?.update_available && ` · update available (${update.latest_version})`}</p>;
        })}</section>}
        {canAuthor && <div className="flex flex-wrap gap-2">{(["skill", "prompt", "tool", "script"] as const).map(kind => <Button key={kind} variant="outline" disabled={busy || !!review} onClick={() => create(kind)}>Create {kind === "tool" ? "preset tool" : kind === "script" ? "script tool" : kind}</Button>)}</div>}
        {author && <LibraryAuthor key={authorDraftKey(workbenchId, authorKind(author.input), author.itemId)} workbenchId={workbenchId} initial={author.input} itemId={author.itemId} onClose={kept => {
          openAuthor(null); setNotice(kept ? "Item draft kept. Choose the same action again to continue it." : "");
        }} onSaved={item => {
          setItems(previous => [...previous.filter(i => !(i.item_id === item.item_id && i.version === item.version)), item]); openAuthor(null); setNotice(`Published ${item.name} · ${item.version}. Configuration unchanged.`);
        }} />}
        {review && <section aria-label="Review bundle changes" className="space-y-3 rounded-lg border p-4">
          <h3 className="text-base font-semibold">Review {review.name}</h3><p>Review these changes before adding them to the unsaved draft.</p>
          <DraftChanges before={review.before} after={review.after} items={items} />
          <div className="flex gap-2"><Button disabled={busy} onClick={() => { setDraft(review.after); setReview(null); setDirty(true); setNotice("Bundle added to draft. Review enabled items, then save the configuration."); }}>Use bundle draft</Button><Button variant="outline" onClick={() => setReview(null)}>Cancel bundle changes</Button></div>
        </section>}
        {sections.map(section => <section key={section.kind} id={`library-${section.kind}`} aria-label={section.name} className="scroll-mt-2 space-y-2">
          <h3 className="text-base font-semibold">{section.name}</h3>
          {!items.some(i => i.kind === section.kind) && <p className="text-muted-foreground">No {section.name.toLowerCase()} available.</p>}
          {items.filter(i => i.kind === section.kind && `${i.name} ${i.description} ${i.version} ${i.scope}`.toLowerCase().includes(query.toLowerCase().trim())).map(item => {
            const key = `${item.item_id}:${item.version}`;
            const editable = itemInput(item);
            const enabled = itemEnabled(draft, item);
            return <article key={key} aria-label={`${item.name} ${item.version}`} className="space-y-2 rounded-lg border p-3">
              <h4 className="text-sm font-semibold">{item.name} · {item.version}</h4>
              <p className="text-xs text-muted-foreground">{item.scope === "platform" ? "Platform" : "Workbench"} · {item.status} · {enabled ? "Enabled" : "Disabled"}{item.kind === "prompt" && ` · ${item.prompt_kind}`}{item.kind === "tool" && item.tool_kind === "script" && " · script"}</p>
              <p className="text-muted-foreground">{item.description}</p>
              {item.forked_from && <p className="text-xs">Forked from {item.forked_from.item_id} · {item.forked_from.version}</p>}
              <div className="flex flex-wrap items-center gap-2">
                {item.kind === "bundle" ? owner && <Button variant="outline" disabled={busy || conflict || !!review || item.status !== "approved"} onClick={() => void apply(item)}>Review bundle</Button>
                  : <label className="flex items-center gap-2"><input type="checkbox" aria-label={`Enable ${item.name} ${item.version}`} checked={enabled} disabled={!owner || busy || conflict || !!review || (!enabled && item.status !== "approved")} onChange={e => { setDraft(toggleItem(draft, item, e.target.checked)); setDirty(true); setNotice(""); }} />Enable</label>}
                {canAuthor && editable && <>
                  {item.scope === "workbench" && <Button variant="outline" disabled={busy || !!review} onClick={() => { const parts = item.version.split(".").map(Number); openAuthor({ input: { ...editable, version: `${parts[0]}.${parts[1]}.${(parts[2] ?? 0) + 1}` }, itemId: item.item_id }); }}>New version</Button>}
                  <Button variant="outline" disabled={busy || !!review} onClick={() => void fork(item)}>Fork</Button>
                </>}
              </div>
              {problems.filter(p => p.includes(item.item_id) || (item.kind === "tool" && p.includes(item.name))).map(p => <p key={p} role="alert" className="text-destructive">{p}</p>)}
              {itemError?.key === key && <p role="alert" className="text-destructive">{itemError.text}</p>}
            </article>;
          })}
        </section>)}
        <section aria-label="Configuration review" className="space-y-2 border-t pt-3"><h3 className="text-base font-semibold">Configuration review</h3>
          <DraftChanges before={config?.snapshot ? snapshotInput(config.snapshot) : { ...draft, tools: [], skills: [], prompts: [], bundles: [] }} after={draft} items={items} />
        </section>
      </>}
      </div>
      <LibraryFooter version={config?.version ?? 0} state={saveState({ draft: !!draft, saving, conflict, failed: !!error && !!draft, dirty, review: !!review, saved: notice === savedNotice })} access={owner ? "owner" : canAuthor ? "editor" : "viewer"}
        status={busy || notice ? (saving ? "Saving configuration…" : busy ? "Loading…" : notice) : ""} error={error}
        onReload={conflict || (!draft && !busy) ? discard : undefined}
        actions={owner && draft ? <>
          <Button disabled={!dirty || busy || conflict || !!review || !draft.model.catalog_entry_id} aria-describedby="library-save-state" onClick={() => void save()}>Save configuration</Button>
          <Button variant="outline" disabled={busy} aria-describedby="library-save-state" onClick={discard}>Discard draft and reload</Button>
        </> : null} />
    </DialogContent>
  </Dialog>;
}

type SaveState = "loading" | "saving" | "conflict" | "failed" | "review" | "unsaved" | "saved" | "clean";
function saveState(s: { draft: boolean; saving: boolean; conflict: boolean; failed: boolean; dirty: boolean; review: boolean; saved: boolean }): SaveState {
  if (s.saving) return "saving";
  if (!s.draft) return "loading";
  if (s.conflict) return "conflict";
  if (s.failed) return "failed";
  if (s.review) return "review";
  if (s.dirty) return "unsaved";
  return s.saved ? "saved" : "clean";
}
const stateLabels: Record<SaveState, string> = {
  loading: "", saving: " · Unsaved draft · Saving…", conflict: " · Unsaved draft · Version conflict: reload to continue",
  failed: " · Unsaved draft · Save failed", review: " · Bundle review pending", unsaved: " · Unsaved draft", saved: " · Saved", clean: " · No unsaved changes",
};
const accessNotes = { owner: "", editor: " · Editors can author; an owner must save the configuration.", viewer: " · Read-only" };

/** Stays below the scrolling catalogue/review so draft state and the save actions are always on screen; it is a flex sibling, so it never overlaps content or focus. */
function LibraryFooter({ version, state, access, status, error, onReload, actions }: { version: number; state: SaveState; access: keyof typeof accessNotes; status: string; error: string; onReload?: () => void; actions: ReactNode }) {
  const tone = state === "conflict" || state === "failed" ? "text-destructive" : state === "unsaved" || state === "review" || state === "saving" ? "text-foreground" : "text-muted-foreground";
  return <footer aria-label="Configuration save" className="shrink-0 space-y-2 border-t pt-3 text-sm">
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" className="max-h-24 overflow-y-auto text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      {state !== "loading" && <p id="library-save-state" className={tone}><span className="text-muted-foreground">Saved configuration version: {version}</span>{stateLabels[state]}{accessNotes[access]}</p>}
      {(onReload || actions) && <div className="flex flex-wrap gap-2">{onReload && <Button onClick={onReload}>Reload Library</Button>}{actions}</div>}
    </div>
  </footer>;
}

function DraftChanges({ before, after, items }: { before: SnapshotInput; after: SnapshotInput; items: LibraryItem[] }) {
  const refs = (input: SnapshotInput) => [
    ...input.tools.map(x => ({ id: x.tool_id, version: x.version })), ...input.skills.map(x => ({ id: x.skill_id, version: x.version })),
    ...(input.prompts ?? []).map(x => ({ id: x.prompt_id, version: x.version })), ...(input.bundles ?? []).map(x => ({ id: x.bundle_id, version: x.version })),
  ];
  const oldRefs = refs(before), newRefs = refs(after);
  const label = (ref: { id: string; version: string }) => `${items.find(i => i.item_id === ref.id && i.version === ref.version)?.name ?? ref.id} · ${ref.version}`;
  const changes = [...oldRefs.filter(a => !newRefs.some(b => a.id === b.id && a.version === b.version)).map(ref => `Remove ${label(ref)}`), ...newRefs.filter(a => !oldRefs.some(b => a.id === b.id && a.version === b.version)).map(ref => `Add ${label(ref)}`)];
  if (before.model.catalog_entry_id !== after.model.catalog_entry_id) changes.push(`Model: ${before.model.catalog_entry_id} → ${after.model.catalog_entry_id}`);
  if (JSON.stringify(before.parameters) !== JSON.stringify(after.parameters)) changes.push(`Parameters: ${JSON.stringify(before.parameters)} → ${JSON.stringify(after.parameters)}`);
  if (JSON.stringify(before.limits) !== JSON.stringify(after.limits)) changes.push(`Limits: ${JSON.stringify(before.limits ?? {})} → ${JSON.stringify(after.limits ?? {})}`);
  return changes.length ? <ul className="list-inside list-disc space-y-1 text-xs">{changes.map(change => <li key={change}>{change}</li>)}</ul> : <p className="text-xs text-muted-foreground">No changes.</p>;
}
