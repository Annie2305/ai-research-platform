"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiRequestError } from "@/lib/api";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus goes when the dialog closes (preventDefault to override Radix's return to the previously focused element). */
  onCloseAutoFocus?: (e: Event) => void;
  kind: "file" | "folder";
  name: string;
  /** Resolves on success; a thrown error is shown inline. */
  onConfirm: () => Promise<void>;
}

/** Confirmation for a delete, which moves the item to the Trash (PR-5.5; HC-06). Destructive actions never run without one. */
export function DeleteDialog({ open, onOpenChange, kind, name, onConfirm, onCloseAutoFocus }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof ApiRequestError ? `${e.message}. Try again.` : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) setError(null);
        onOpenChange(o);
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Delete {kind}?</DialogTitle>
          <DialogDescription className="break-words">
            {kind === "folder"
              ? `“${name}” and everything in it move to the Trash (below the File Explorer), where you can restore them until they're permanently deleted.`
              : `“${name}” moves to the Trash (below the File Explorer), where you can restore it with its versions until it's permanently deleted.`}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? "Deleting…" : `Delete ${kind}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
