"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export function DeleteWorkbenchDialog({ open, onOpenChange, name, onDelete }: {
  open: boolean; onOpenChange: (open: boolean) => void; name: string; onDelete: () => Promise<boolean>;
}) {
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Dialog open={open} onOpenChange={value => { if (!busy) { setConfirmation(""); setError(""); onOpenChange(value); } }}>
    <DialogContent onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onInteractOutside={event => { if (busy) event.preventDefault(); }}>
      <DialogHeader><DialogTitle>Delete workbench?</DialogTitle><DialogDescription>“{name}” will be removed for all members. Existing records are retained, but you cannot restore the workbench from this app.</DialogDescription></DialogHeader>
      <form className="space-y-4" onSubmit={async event => {
        event.preventDefault();
        if (busy || confirmation !== name) return;
        setBusy(true); setError("");
        try {
          if (await onDelete()) { setConfirmation(""); onOpenChange(false); }
        } catch (error) { setError(error instanceof Error ? error.message : "Couldn't delete this workbench. Try again."); }
        finally { setBusy(false); }
      }}>
        <label className="block space-y-2 text-sm">Type the workbench name to confirm
          <input aria-label="Workbench name to confirm deletion" autoComplete="off" spellCheck={false} disabled={busy} className="w-full rounded-md border bg-background px-3 py-2" value={confirmation} onChange={event => setConfirmation(event.target.value)} />
        </label>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {busy && <p role="status">Deleting workbench…</p>}
        <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={() => { setConfirmation(""); setError(""); onOpenChange(false); }}>Cancel</Button><Button type="submit" variant="destructive" disabled={busy || confirmation !== name}>Delete workbench</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
