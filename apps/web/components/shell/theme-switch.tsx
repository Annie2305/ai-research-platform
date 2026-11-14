"use client";

import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { safeStorage, storageKeys } from "@/lib/browser-storage";

export function ThemeSwitch() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const saved = safeStorage.getItem(storageKeys.theme);
    const initial = saved === "dark" || (saved !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    setDark(initial);
    document.documentElement.classList.toggle("dark", initial);
  }, []);
  return <Button variant="ghost" size="icon" aria-label="Dark mode" aria-pressed={dark} onClick={() => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    safeStorage.setItem(storageKeys.theme, next ? "dark" : "light");
  }}>{dark ? <Sun className="size-4" aria-hidden /> : <Moon className="size-4" aria-hidden />}</Button>;
}
