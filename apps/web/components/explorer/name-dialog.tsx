"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError } from "@/lib/api";

type Noun = "file" | "folder";

/** Client-side mirror of the contract `Name` rules plus sibling uniqueness (PR-5.6). The server re-checks everything. */
export function validateItemName(noun: Noun, name: string, siblingNames: readonly string[], parentPath: string): string | null {
  if (!name) return `Enter a ${noun} name.`;
  if (/[/\\]/.test(name)) return `${noun === "file" ? "File" : "Folder"} names can't contain / or \\.`;
  if (name === "." || name === "..") return "Choose a different name.";
  if (name.length > 255) return "Use 255 characters or fewer.";
  if (siblingNames.includes(name)) return duplicateMessage(name, parentPath);
  return null;
}

const duplicateMessage = (name: string, parentPath: string) => `An item named “${name}” already exists in ${parentPath}. Choose another name.`;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus goes when the dialog closes (preventDefault to override Radix's return to the previously focused element). */
  onCloseAutoFocus?: (e: Event) => void;
  noun: Noun;
  title: string;
  description: string;
  submitLabel: string;
  initialName?: string;
  /** Folder the name must be unique in, for messages. */
  parentPath: string;
  /** Names already used in that folder (folders and files), excluding the item being renamed. */
  siblingNames: readonly string[];
  /** Rename: submitting the unchanged name just closes the dialog. */
  closeIfUnchanged?: boolean;
  /** Resolves on success; a thrown ApiRequestError is shown inline. */
  onSubmit: (name: string) => Promise<void>;
}

/** Name entry for new folders, renames and copies. */
export function NameDialog({ open, onOpenChange, noun, title, description, submitLabel, initialName = "", parentPath, siblingNames, closeIfUnchanged = false, onSubmit, onCloseAutoFocus }: Props) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (closeIfUnchanged && trimmed === initialName) return onOpenChange(false);
    const invalid = validateItemName(noun, trimmed, siblingNames, parentPath);
    if (invalid) return setError(invalid);
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ApiRequestError && err.error.code === "conflict") setError(duplicateMessage(trimmed, parentPath));
      else setError(err instanceof ApiRequestError ? `${err.message}. Try again.` : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setName(initialName);
          setError(null);
        }
        onOpenChange(o);
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <form onSubmit={handleSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="item-name">{noun === "file" ? "File name" : "Folder name"}</Label>
            <Input
              id="item-name"
              name="item-name"
              autoComplete="off"
              spellCheck={false}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onFocus={(e) => {
                // Select the base name, not the extension, like desktop file managers.
                const dot = e.target.value.lastIndexOf(".");
                e.target.setSelectionRange(0, noun === "file" && dot > 0 ? dot : e.target.value.length);
              }}
              maxLength={255}
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "item-name-error" : undefined}
            />
            {error && (
              <p id="item-name-error" role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
