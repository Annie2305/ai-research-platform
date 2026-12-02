import type { File as ApiFile } from "@arp/shared-types";

/**
 * Explorer file search (HC-07): name/path search over one workbench's files, or over the resources shared with it,
 * with file-type filters. It asks the server (`searchFiles`), which walks the whole tree, so collapsed and never-opened
 * folders are searched too; nothing here filters the rendered tree.
 */

/** Where a search looks. "shared" means resources other workbenches granted to this one (read-only). */
export type SearchScope = "workbench" | "shared";

export interface FileType {
  id: string;
  label: string;
  /** Lower-case extensions without the dot. */
  extensions: readonly string[];
}

/** Type filters, by file extension (what people see in names). "all" is no filter. */
export const FILE_TYPES: readonly FileType[] = [
  { id: "data", label: "Data (CSV, TSV, JSON, XLSX)", extensions: ["csv", "tsv", "json", "jsonl", "xlsx", "xls", "parquet"] },
  { id: "text", label: "Text and Markdown", extensions: ["md", "markdown", "txt", "log", "rst"] },
  { id: "pdf", label: "PDF", extensions: ["pdf"] },
  { id: "images", label: "Images", extensions: ["png", "jpg", "jpeg", "gif", "svg", "webp", "tif", "tiff", "bmp"] },
  { id: "code", label: "Code and notebooks", extensions: ["py", "ipynb", "r", "m", "js", "ts", "sh", "c", "cpp", "h", "yaml", "yml", "toml"] },
];
export const ALL_TYPES = "all";

/** The server returns at most this many matches per request (contract `searchFiles`). */
export const SEARCH_LIMIT = 200;

export interface SearchRequest {
  workbenchId: string;
  scope: SearchScope;
  /** Typed name or path text, trimmed. Empty with a type filter lists every file of that type. */
  query: string;
  type: string;
}

export interface SearchResult {
  /** The request this answers (`searchKey`): results for another query, filter or workbench are never applied. */
  key: string;
  files: ApiFile[];
  /** A server request hit its limit, so matches beyond it weren't returned. */
  truncated: boolean;
}

export const fileType = (id: string) => FILE_TYPES.find((t) => t.id === id);

/** True when there is something to search for. */
export const isSearching = (r: Pick<SearchRequest, "query" | "type">) => r.query.length > 0 || r.type !== ALL_TYPES;

export const searchKey = (r: SearchRequest) => JSON.stringify([r.workbenchId, r.scope, r.query, r.type]);

export const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

export const matchesType = (file: ApiFile, type: string) => type === ALL_TYPES || !!fileType(type)?.extensions.includes(extensionOf(file.name ?? ""));

const inScope = (file: ApiFile, scope: SearchScope) => !file.deleted && (scope === "shared" ? !!file.shared : !file.shared);

type SearchFn = (workbenchId: string, query: string, includeShared: boolean) => Promise<ApiFile[]>;

/**
 * Runs one search. With typed text, one request, then the type filter. With only a type, one request per extension
 * (`.csv`, …), each matching that extension anywhere in the path; results are then narrowed to names that end with it.
 * The shared scope asks with `include_shared` and keeps only shared (read-only) files.
 */
export async function runSearch(search: SearchFn, r: SearchRequest): Promise<SearchResult> {
  const includeShared = r.scope === "shared";
  const queries = r.query ? [r.query] : (fileType(r.type)?.extensions.map((e) => `.${e}`) ?? []);
  const answers = await Promise.all(queries.map((q) => search(r.workbenchId, q, includeShared)));
  const byId = new Map<string, ApiFile>();
  for (const f of answers.flat()) if (f.id && inScope(f, r.scope) && matchesType(f, r.type)) byId.set(f.id, f);
  const files = [...byId.values()].sort((a, b) => (a.path ?? "").localeCompare(b.path ?? "") || (a.id ?? "").localeCompare(b.id ?? ""));
  // The server caps each scope at SEARCH_LIMIT on its own (contract 0.4.16), so count only this scope's rows.
  const ofScope = (f: ApiFile) => (r.scope === "shared" ? !!f.shared : !f.shared);
  return { key: searchKey(r), files, truncated: answers.some((a) => a.filter(ofScope).length >= SEARCH_LIMIT) };
}

/** One line summarising an answered search (shown in the pane and announced). Always names the scope. */
export function resultText(r: SearchRequest, result: SearchResult, workbenchName: string): string {
  const where = r.scope === "shared" ? `shared with ${workbenchName}` : `in ${workbenchName}`;
  const filters = [r.query ? `for “${r.query}”` : "", r.type !== ALL_TYPES ? `(${fileType(r.type)?.label ?? r.type})` : ""].filter(Boolean).join(" ");
  const n = result.files.length;
  if (result.truncated) {
    // A request stopped at the server's limit, so the count is a lower bound, never a total.
    const limit = r.query
      ? `The search stopped at ${SEARCH_LIMIT} matches by path; type more of the name or path to narrow it.`
      : `One or more file types stopped at ${SEARCH_LIMIT} matches; type part of a name or path to narrow the search.`;
    return n > 0 ? `At least ${n === 1 ? "1 match" : `${n} matches`} ${where} ${filters}. ${limit}` : `No matches shown ${where} ${filters}. ${limit}`;
  }
  if (n > 0) return `${n === 1 ? "1 match" : `${n} matches`} ${where} ${filters}.`;
  const hint =
    r.scope === "shared"
      ? `Only resources other workbenches shared with ${workbenchName} are searched here; choose This workbench for its own files.`
      : r.type !== ALL_TYPES
        ? "Check the spelling, try part of a name or path, or choose All types."
        : "Check the spelling or try part of a name or path.";
  return `No matches ${where} ${filters}. ${hint}`;
}
