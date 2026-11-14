"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { safeStorage, storageKeys } from "@/lib/browser-storage";
import { Button } from "@/components/ui/button";
import { WorkbenchNameDialog } from "@/components/workbench/workbench-name-dialog";

/** Entry: open the last-used workbench (if still accessible) or the first one. */
export default function Home() {
  const router = useRouter();
  const [message, setMessage] = useState("Loading workbenches…");
  const [empty, setEmpty] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [me, page] = await Promise.all([api.me(), api.listWorkbenches()]);
        const items = page.items ?? [];
        const last = safeStorage.getItem(storageKeys.lastWorkbench(me.id ?? ""));
        const target = items.find((w) => w.id === last) ?? items[0];
        if (cancelled) return;
        if (target) router.replace(`/w/${target.id}`);
        else { setMessage("You aren't a member of any workbench yet."); setEmpty(true); }
      } catch {
        if (!cancelled) setMessage("Couldn't load workbenches. Check that the API is running.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  return (
    <main className="grid h-screen place-content-center justify-items-center gap-4 text-sm text-muted-foreground">
      <p role="status">{message}</p>
      {empty && <Button onClick={() => setCreateOpen(true)}>Create workbench</Button>}
      <WorkbenchNameDialog open={createOpen} onOpenChange={setCreateOpen} title="Create workbench" description="Create a workspace for your files and research conversations." submitLabel="Create" onSubmit={async name => {
        const workbench = await api.createWorkbench(name);
        router.replace(`/w/${workbench.id}`);
      }} />
    </main>
  );
}
