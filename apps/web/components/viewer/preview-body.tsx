"use client";

import type { File as ApiFile, FileVersion } from "@arp/shared-types";
import type { ViewerFormat } from "@/lib/viewer-formats";

interface Props {
  file: ApiFile;
  version: FileVersion;
  format: ViewerFormat;
  /** HTML source with unsaved edits; the preview always shows the saved version. */
  dirtySource: string | null;
}

/** Isolated previews (HTML, SVG, images) and PDF. Filled in by ticket 04. */
export function PreviewBody({ format }: Props) {
  return <p className="p-6 text-sm text-muted-foreground">Preview for {format} files isn't available yet. Use the download button.</p>;
}
