"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { File as ApiFile } from "@arp/shared-types";
import { FileText, LoaderCircle, RotateCcw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { fileErrorText } from "@/lib/file-actions";
import { ALL_TYPES, FILE_TYPES, isSearching, resultText, runSearch, searchKey, type SearchRequest, type SearchResult, type SearchScope } from "@/lib/file-search";
import { cn } from "@/lib/utils";

/**
 * Explorer search (HC-07): a name/path search field, a scope (this workbench, or resources shared with it) and a
 * file-type filter. The server searches the whole scope, so collapsed and unloaded folders count. While a search is
 * active its results cover the tree, which stays mounted underneath: clearing the search returns to the same
 * expanded folders, selection and scroll position.
 */
export interface FileSearchState {
  query: string;
  setQuery: (q: string) => void;
  scope: SearchScope;
  setScope: (s: SearchScope) => void;
  type: string;
  setType: (t: string) => void;
  /** Something to search for (text or a type filter). */
  searching: boolean;
  /** The results cover the tree: a search, or the shared scope (which has its own empty state). */
  covering: boolean;
  /** The shared scope is chosen and this workbench has nothing shared with it: nothing to search. */
  nothingShared: boolean;
  request: SearchRequest;
  /** Results answering exactly the current request, or null while any request for it is in flight or it failed. */
  answer: SearchResult | null;
  /** Error for exactly the current request. */
  error: string | null;
  active: number;
  setActive: (i: number) => void;
  retry: () => void;
  reset: () => void;
  open: (file: ApiFile) => void;
  input: React.RefObject<HTMLInputElement | null>;
  listId: string;
}

const DEBOUNCE_MS = 200;

export function useFileSearch({
  workbenchId,
  revision,
  onOpenFile,
  sharedEmpty = false,
}: {
  workbenchId: string;
  /** The workbench's shared listing has loaded and is empty. */
  sharedEmpty?: boolean;
  /** Bumped when files change (writes here or elsewhere), so an open search is asked again. */
  revision: number;
  onOpenFile?: (file: ApiFile) => void;
}): FileSearchState {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("workbench");
  const [type, setType] = useState(ALL_TYPES);
  const [answer, setAnswer] = useState<SearchResult | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(null);
  const [active, setActive] = useState(0);
  const [retries, setRetries] = useState(0);
  /** A request for the current search is scheduled or in flight: no earlier answer may be shown or acted on. */
  const [pending, setPending] = useState(false);
  const seq = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  // Another workbench starts with a fresh search; an answer for the previous one can't apply (its key differs).
  useEffect(() => {
    setQuery("");
    setType(ALL_TYPES);
    setScope("workbench");
    setAnswer(null);
    setError(null);
  }, [workbenchId]);

  const trimmed = query.trim();
  const request: SearchRequest = { workbenchId, scope, query: trimmed, type };
  const key = searchKey(request);
  const searching = isSearching(request);
  const nothingShared = scope === "shared" && sharedEmpty;
  const shownKey = useRef<string | null>(null);

  // A layout effect, so `pending` is set before the browser paints or handles another key: from the moment a request
  // is due, an earlier answer (even one for the same text) is no longer actionable.
  useLayoutEffect(() => {
    const mine = ++seq.current;
    if (!searching || nothingShared) {
      setPending(false);
      return;
    }
    setPending(true);
    const req: SearchRequest = { workbenchId, scope, query: trimmed, type };
    const timer = setTimeout(() => {
      runSearch(api.searchFiles, req).then(
        (result) => {
          // Only the newest request applies: an older answer (another query, filter, scope or workbench) is dropped.
          if (mine !== seq.current) return;
          // A refresh of the same request keeps the highlighted row where it was, as far as it still exists.
          setActive((a) => (shownKey.current === result.key ? Math.min(a, Math.max(result.files.length - 1, 0)) : 0));
          shownKey.current = result.key;
          setAnswer(result);
          setError(null);
          setPending(false);
        },
        (e: unknown) => {
          if (mine !== seq.current) return;
          // A failure replaces any earlier results: they may no longer be true (access lost, files gone).
          shownKey.current = null;
          setAnswer(null);
          setError({ key: searchKey(req), text: fileErrorText(e, "you don't have access to this workbench's files.") });
          setPending(false);
        },
      );
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [workbenchId, scope, trimmed, type, searching, nothingShared, revision, retries]);

  const current = !pending && answer?.key === key ? answer : null;
  const reset = () => {
    setQuery("");
    setType(ALL_TYPES);
    setScope("workbench");
    input.current?.focus();
  };
  return {
    query,
    setQuery,
    scope,
    setScope,
    type,
    setType,
    searching,
    covering: searching || scope === "shared",
    nothingShared,
    request,
    answer: current,
    error: !pending && error?.key === key && !current ? error.text : null,
    active,
    setActive,
    retry: () => {
      setRetries((n) => n + 1);
      input.current?.focus();
    },
    reset,
    open: (file) => onOpenFile?.(file),
    input,
    listId,
  };
}

/** The search field, scope and type filter, with Clear and Reset. Arrow keys move through results; Enter opens one. */
export function FileSearchControls({ search, workbenchName }: { search: FileSearchState; workbenchName: string }) {
  const { query, setQuery, scope, setScope, type, setType, answer, active, setActive, covering, input, listId } = search;
  const files = answer?.files ?? [];
  const hintId = useId();
  const scopeName = useId();
  const filtered = covering;

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Keys that confirm or cancel an input method's composition belong to the IME, not to the results.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!files.length) return;
      e.preventDefault();
      setActive(e.key === "ArrowDown" ? Math.min(active + 1, files.length - 1) : Math.max(active - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Only results answering the text typed now: Enter while a newer search is pending does nothing.
      const file = files[active];
      if (file) search.open(file);
      else if (search.error) search.retry();
    } else if (e.key === "Escape" && filtered) {
      e.preventDefault();
      e.stopPropagation();
      search.reset();
    }
  };

  return (
    <div className="flex flex-col gap-1" role="search" aria-label="Search files">
      <div className="relative flex items-center">
        <Search aria-hidden className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label="Search by name or path"
          aria-describedby={hintId}
          aria-expanded={files.length > 0}
          aria-controls={covering ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={files.length ? `${listId}-${active}` : undefined}
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          placeholder={scope === "shared" ? `Search shared with ${workbenchName}…` : `Search ${workbenchName}…`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          className="h-7 w-full min-w-0 rounded-md border border-input bg-background pr-7 pl-7 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <Button
            variant="ghost"
            size="icon-xs"
            className="absolute right-0.5"
            aria-label="Clear search"
            onClick={() => {
              setQuery("");
              input.current?.focus();
            }}
          >
            <X aria-hidden />
          </Button>
        )}
      </div>
      <p id={hintId} className="sr-only">
        Searches every folder, including closed ones. Down and Up arrows choose a result, Enter opens it, Escape clears the search.
      </p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <fieldset className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <legend className="sr-only">Search in</legend>
          <span aria-hidden className="text-muted-foreground">
            In:
          </span>
          <label className="flex items-center gap-1">
            <input type="radio" name={scopeName} className="accent-primary" checked={scope === "workbench"} onChange={() => setScope("workbench")} />
            This workbench
          </label>
          <label className="flex items-center gap-1">
            <input type="radio" name={scopeName} className="accent-primary" checked={scope === "shared"} onChange={() => setScope("shared")} />
            Shared with it
          </label>
        </fieldset>
        <label className="flex min-w-0 items-center gap-1">
          <span className="text-muted-foreground">Type:</span>
          <select
            aria-label="File type"
            value={type}
            onChange={(e) => setType(e.target.value)}
            className="h-6 min-w-0 max-w-full rounded-md border border-input bg-background px-1 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <option value={ALL_TYPES}>All types</option>
            {FILE_TYPES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        {filtered && (
          <Button variant="ghost" size="xs" onClick={search.reset}>
            <RotateCcw aria-hidden />
            Reset filters
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Results covering the tree while a search is active: loading, error (with Try again), no match, or the matches with
 * their full paths (same-named files differ by path) and a read-only mark on shared resources. The visible summary
 * isn't live; `liveRoot` gets the announced copy (portalled to body, so a hidden compact pane can't silence it).
 */
export function FileSearchResults({ search, workbenchName, liveRoot }: { search: FileSearchState; workbenchName: string; liveRoot: HTMLElement | null }) {
  const { answer, error, request, active, setActive, listId, searching, covering, nothingShared } = search;
  const files = answer?.files ?? [];

  // The highlighted result stays in view as the arrow keys move through a long list.
  useEffect(() => {
    if (files.length) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [listId, active, files]);

  const where = request.scope === "shared" ? `shared with ${workbenchName}` : workbenchName;
  const loading = searching && !nothingShared && !answer && !error;
  const summary = !covering
    ? ""
    : nothingShared
      ? `Nothing is shared with ${workbenchName}. Files and folders other workbenches share with it appear here, read-only; choose This workbench for its own files.`
      : !searching
        ? `Type part of a name or path, or choose a type, to search resources shared with ${workbenchName}.`
        : error
          ? `Couldn't search ${where}: ${error.replace(/\.$/, "")}. Choose Try again or press Enter.`
          : answer
            ? resultText(request, answer, workbenchName)
            : `Searching ${where}…`;
  // One live region, mounted from the start in the same place (empty while idle): only its text changes, so the first
  // status ("Searching…") is announced too.
  const live = liveRoot
    ? createPortal(
        <p role="status" aria-label="File search status" className="sr-only">
          {summary}
        </p>,
        liveRoot,
      )
    : null;

  return (
    <>
      {live}
      {covering && (
    <div className="absolute inset-0 flex flex-col overflow-hidden bg-background" data-testid="file-search-results">
      <p className={cn("shrink-0 border-b px-3 py-1.5 text-xs break-words", error ? "text-destructive" : "text-muted-foreground")} data-testid="file-search-summary">
        {loading && <LoaderCircle aria-hidden className="mr-1 inline size-3 animate-spin align-[-2px] motion-reduce:animate-none" />}
        {summary}
      </p>
      {error && (
        <div className="px-3 py-2">
          <Button variant="outline" size="xs" onClick={search.retry}>
            Try again
          </Button>
        </div>
      )}
      <ul id={listId} role="listbox" aria-label="Search results" className={cn("min-h-0 flex-1 overflow-auto p-1", files.length === 0 && "hidden")}>
        {files.map((f, i) => (
          <li
            key={f.id}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === active}
            // Focus stays in the search field; the field's aria-activedescendant names the highlighted result.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setActive(i);
              search.open(f);
            }}
            onMouseMove={() => i !== active && setActive(i)}
            className={cn("flex min-w-0 cursor-default items-start gap-2 rounded-md px-2 py-1 text-xs", i === active && "bg-accent text-accent-foreground")}
          >
            <FileText aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium break-words">{f.name}</span>
              <span className="block break-all text-muted-foreground">{f.path}</span>
              {f.shared && <span className="mt-0.5 inline-block rounded border px-1 text-[0.65rem] text-muted-foreground">Shared, read-only</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
      )}
    </>
  );
}
