"use client";

import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { safeStorage, storageKeys } from "@/lib/browser-storage";

/** Dark-mode preference (PR-6.2), shared by the header button and the compact overflow menu. */
export function useDarkMode() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const saved = safeStorage.getItem(storageKeys.theme);
    const initial = saved === "dark" || (saved !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    setDark(initial);
    document.documentElement.classList.toggle("dark", initial);
  }, []);
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    safeStorage.setItem(storageKeys.theme, next ? "dark" : "light");
  };
  return { dark, toggle };
}

export function ThemeSwitch({ dark, onToggle }: { dark: boolean; onToggle: () => void }) {
  return <Button variant="ghost" size="icon" aria-label="Dark mode" aria-pressed={dark} onClick={onToggle}>
    {dark ? <Sun className="size-4" aria-hidden /> : <Moon className="size-4" aria-hidden />}
  </Button>;
}
