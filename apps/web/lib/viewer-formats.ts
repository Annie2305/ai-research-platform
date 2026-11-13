import type { File as ApiFile } from "@arp/shared-types";

/** How the Result Viewer handles a file (PR-4.1). The server-assigned media type decides, never the extension alone. */
export type ViewerFormat = "csv" | "markdown" | "txt" | "html" | "svg" | "image" | "pdf" | "unsupported";

export function viewerFormat(mediaType: string | undefined): ViewerFormat {
  switch (mediaType) {
    case "text/csv":
      return "csv";
    case "text/markdown":
      return "markdown";
    case "text/plain":
      return "txt";
    case "text/html":
      return "html";
    case "image/svg+xml":
      return "svg";
    case "image/png":
    case "image/jpeg":
      return "image";
    case "application/pdf":
      return "pdf";
    default:
      return "unsupported";
  }
}

/** Formats a writer can edit in the viewer. Edits save as a new version (PR-4.2, PR-4.4). */
export const EDITABLE_FORMATS: ReadonlySet<ViewerFormat> = new Set(["csv", "markdown", "txt", "html"]);

/**
 * Preview size limits per format (PR-4.5). Above the limit the viewer offers a download only.
 * One place to configure them; the backend phases move these into platform settings.
 */
export const PREVIEW_LIMIT_BYTES: Record<Exclude<ViewerFormat, "unsupported">, number> = {
  csv: 5 * 1024 * 1024,
  markdown: 2 * 1024 * 1024,
  txt: 5 * 1024 * 1024,
  html: 2 * 1024 * 1024,
  svg: 2 * 1024 * 1024,
  image: 20 * 1024 * 1024,
  pdf: 50 * 1024 * 1024,
};

/** Attachment URL for a version (always a download from the API origin, ADR-017). */
export const versionContentUrl = (file: Pick<ApiFile, "id">, versionId: string) =>
  `/api/v1/files/${encodeURIComponent(file.id ?? "")}/versions/${encodeURIComponent(versionId)}/content`;
