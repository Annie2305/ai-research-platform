import type { File as ApiFile } from "@arp/shared-types";

/**
 * Explorer file search (HC-07): name/path search over one workbench's files, or over the resources shared with it.
 * It asks the server (`searchFiles`), which walks the whole tree, so collapsed and never-opened folders are searched
 * too; nothing here filters the rendered tree. (HC-10 removed the file-type filter; types still decide preview and
 * download behaviour, `lib/viewer-formats.ts`.)
 */

/** Where a search looks. "shared" means resources other workbenches granted to this one (read-only). */
export type SearchScope = "workbench" | "shared";

/** The server returns at most this many matches per request (contract `searchFiles`). */
export const SEARCH_LIMIT = 200;

export interface SearchRequest {
  workbenchId: string;
  scope: SearchScope;
  /** Typed name or path text, trimmed. */
  query: string;
}

export interface SearchResult {
  /** The request this answers (`searchKey`): results for another query, scope or workbench are never applied. */
  key: string;
  files: ApiFile[];
  /** A server request hit its limit, so matches beyond it weren't returned. */
  truncated: boolean;
}

/** True when there is something to search for. */
export const isSearching = (r: Pick<SearchRequest, "query">) => r.query.length > 0;

export const searchKey = (r: SearchRequest) => JSON.stringify([r.workbenchId, r.scope, r.query]);

const ofScope = (file: ApiFile, scope: SearchScope) => (scope === "shared" ? !!file.shared : !file.shared);
const inScope = (file: ApiFile, scope: SearchScope) => !file.deleted && ofScope(file, scope);

type SearchFn = (workbenchId: string, query: string, includeShared: boolean) => Promise<ApiFile[]>;

/** Runs one search: one request for the typed text. The shared scope asks with `include_shared` and keeps only shared (read-only) files. */
export async function runSearch(search: SearchFn, r: SearchRequest): Promise<SearchResult> {
  const includeShared = r.scope === "shared";
  const answer = await search(r.workbenchId, r.query, includeShared);
  const byId = new Map<string, ApiFile>();
  for (const f of answer) if (f.id && inScope(f, r.scope)) byId.set(f.id, f);
  const files = [...byId.values()].sort((a, b) => (a.path ?? "").localeCompare(b.path ?? "") || (a.id ?? "").localeCompare(b.id ?? ""));
  // The server caps each scope at SEARCH_LIMIT on its own (contract 0.4.16), so count only this scope's rows.
  return { key: searchKey(r), files, truncated: answer.filter((f) => ofScope(f, r.scope)).length >= SEARCH_LIMIT };
}

/** One line summarising an answered search (shown in the pane and announced). Always names the scope. */
export function resultText(r: SearchRequest, result: SearchResult, workbenchName: string): string {
  const where = r.scope === "shared" ? `shared with ${workbenchName}` : `in ${workbenchName}`;
  const n = result.files.length;
  if (result.truncated) {
    // The request stopped at the server's limit, so the count is a lower bound, never a total.
    const limit = `The search stopped at ${SEARCH_LIMIT} matches by path; type more of the name or path to narrow it.`;
    return n > 0 ? `At least ${n === 1 ? "1 match" : `${n} matches`} ${where} for “${r.query}”. ${limit}` : `No matches shown ${where} for “${r.query}”. ${limit}`;
  }
  if (n > 0) return `${n === 1 ? "1 match" : `${n} matches`} ${where} for “${r.query}”.`;
  const hint =
    r.scope === "shared"
      ? `Only resources other workbenches shared with ${workbenchName} are searched here; choose This workbench for its own files.`
      : "Check the spelling or try part of a name or path.";
  return `No matches ${where} for “${r.query}”. ${hint}`;
}
