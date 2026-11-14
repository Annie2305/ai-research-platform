"use client";

import { useState } from "react";
import type { Workbench } from "@arp/shared-types";
import { Check, ChevronsUpDown, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { WorkbenchNameDialog } from "./workbench-name-dialog";
import { DeleteWorkbenchDialog } from "./delete-workbench-dialog";

interface Props {
  workbenches: Workbench[];
  current: Workbench;
  onSwitch: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
  onRename: (name: string) => Promise<void>;
  onDelete: () => Promise<boolean>;
}

const ROLE_LABEL: Record<Workbench["my_role"], string> = { owner: "Owner", editor: "Editor", viewer: "Viewer" };

/** Top-navigation Workbench Switcher (v0.2 §4.5, PR-1.1). Rename is offered to owners only (PR-1.4). */
export function WorkbenchSwitcher({ workbenches, current, onSwitch, onCreate, onRename, onDelete }: Props) {
  const [dialog, setDialog] = useState<"create" | "rename" | "delete" | null>(null);
  const canRename = current.my_role === "owner";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="max-w-72 justify-between gap-2" aria-label={`Workbench: ${current.name}`}>
            <span className="truncate">{current.name}</span>
            <ChevronsUpDown className="size-4 opacity-60" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuLabel>Workbenches</DropdownMenuLabel>
          {workbenches.map((w) => (
            <DropdownMenuItem key={w.id} onSelect={() => onSwitch(w.id)} className="justify-between">
              <span className="truncate">{w.name}</span>
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                {ROLE_LABEL[w.my_role]}
                {w.id === current.id ? <Check className="size-4" aria-label="Current" /> : <span className="size-4" />}
              </span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog("create")}>
            <Plus className="size-4" aria-hidden /> Create workbench…
          </DropdownMenuItem>
          {canRename && (
            <DropdownMenuItem onSelect={() => setDialog("rename")}>
              <Pencil className="size-4" aria-hidden /> Rename current workbench…
            </DropdownMenuItem>
          )}
          {canRename && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setDialog("delete")}>
              <Trash2 className="size-4" aria-hidden /> Delete current workbench…
            </DropdownMenuItem>
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteWorkbenchDialog open={dialog === "delete"} onOpenChange={open => setDialog(open ? "delete" : null)} name={current.name} onDelete={onDelete} />

      <WorkbenchNameDialog
        open={dialog === "create"}
        onOpenChange={(o) => setDialog(o ? "create" : null)}
        title="Create workbench"
        description="A workbench keeps its files, chats and jobs separate from other research programmes. You'll be its owner."
        submitLabel="Create"
        onSubmit={onCreate}
      />
      <WorkbenchNameDialog
        open={dialog === "rename"}
        onOpenChange={(o) => setDialog(o ? "rename" : null)}
        title="Rename workbench"
        description="Renaming doesn't change the workbench ID, so links, lineage and grants keep working."
        submitLabel="Rename"
        initialName={current.name}
        onSubmit={onRename}
      />
    </>
  );
}
