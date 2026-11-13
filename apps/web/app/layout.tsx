import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI Research Platform",
  description: "Multi-workbench agentic research platform",
};

// No web-font download at build time: the app must build in restricted enterprise networks (AP-06).
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="font-sans">
      <body className="h-screen overflow-hidden antialiased">{children}</body>
    </html>
  );
}
