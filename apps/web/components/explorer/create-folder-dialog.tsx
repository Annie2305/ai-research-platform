"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError } from "@/lib/api";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Path of the folder the new folder goes into, for the description. */
  parentPath: string;
  /** Names already used by loaded siblings (folders and files), for the uniqueness check (PR-5.6). */
  siblingNames: readonly string[];
  /** Resolves on success; a thrown ApiRequestError is shown inline. */
  onSubmit: (name: string) => Promise<void>;
}

/** Client-side mirror of the contract `Name` rules plus sibling uniqueness. The server re-checks everything. */
export function validateFolderName(name: string, siblingNames: readonly string[], parentPath: string): string | null {
  if (!name) return "Enter a folder name.";
  if (/[/\\]/.test(name)) return "Folder names can't contain / or \\.";
  if (name === "." || name === "..") return "Choose a different name.";
  if (name.length > 255) return "Use 255 characters or fewer.";
  if (siblingNames.includes(name)) return duplicateMessage(name, parentPath);
  return null;
}

const duplicateMessage = (name: string, parentPath: string) => `An item named “${name}” already exists in ${parentPath}. Choose another name.`;

export function CreateFolderDialog({ open, onOpenChange, parentPath, siblingNames, onSubmit }: Props) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    const invalid = validateFolderName(trimmed, siblingNames, parentPath);
    if (invalid) return setError(invalid);
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ApiRequestError && err.error.code === "conflict") setError(duplicateMessage(trimmed, parentPath));
      else setError(err instanceof ApiRequestError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setName("");
          setError(null);
        }
        onOpenChange(o);
      }}
    >
      <DialogContent>
        <form onSubmit={handleSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New folder</DialogTitle>
            <DialogDescription>Create a folder in {parentPath}.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="folder-name">Folder name</Label>
            <Input
              id="folder-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={255}
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "folder-name-error" : undefined}
            />
            {error && (
              <p id="folder-name-error" role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              Create folder
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
