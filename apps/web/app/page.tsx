"use client";

import { useEffect, useState } from "react";
import type { User, Workbench } from "@arp/shared-types";
import { api } from "@/lib/api";

/** Slice 1 placeholder: proves the web → mock API wiring. Replaced by the three-column layout in slice 2. */
export default function Home() {
  const [me, setMe] = useState<User | null>(null);
  const [workbenches, setWorkbenches] = useState<Workbench[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api.me(), api.listWorkbenches()])
      .then(([u, page]) => {
        setMe(u);
        setWorkbenches(page.items ?? []);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  return (
    <main className="mx-auto max-w-xl p-8">
      <h1 className="text-xl font-semibold">AI Research Platform</h1>
      {error && <p role="alert" className="mt-4 text-red-600">{error}</p>}
      {me && <p className="mt-2 text-sm text-neutral-500">Signed in as {me.display_name}</p>}
      <ul className="mt-6 space-y-1" aria-label="Workbenches">
        {workbenches.map((w) => (
          <li key={w.id}>
            {w.name} <span className="text-xs text-neutral-500">({w.my_role})</span>
          </li>
        ))}
      </ul>
    </main>
  );
}
