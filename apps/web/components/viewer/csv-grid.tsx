"use client";

import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Rows per page. Paging keeps the DOM small for large files (PR-4.2). */
export const CSV_PAGE_SIZE = 50;

interface Props {
  name: string;
  /** First row is the header. */
  rows: string[][];
  editable: boolean;
  onChange: (rows: string[][]) => void;
}

const numberFormat = new Intl.NumberFormat();

/** Paged CSV grid (PR-4.1). Cells render as text only; editing changes the draft, saving is the panel's job. */
export function CsvGrid({ name, rows, editable, onChange }: Props) {
  const [page, setPage] = useState(0);
  const [header = [], ...body] = rows;
  const pages = Math.max(1, Math.ceil(body.length / CSV_PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const start = current * CSV_PAGE_SIZE;
  const visible = body.slice(start, start + CSV_PAGE_SIZE);
  const columns = Math.max(header.length, ...visible.map((r) => r.length));

  const setCell = (rowIndex: number, col: number, value: string) => {
    const next = rows.slice();
    const row = [...rows[rowIndex + 1]!];
    next[rowIndex + 1] = row;
    while (row.length <= col) row.push("");
    row[col] = value;
    onChange(next);
  };

  if (rows.length === 0) return <p className="p-4 text-sm text-muted-foreground">This CSV file is empty.</p>;

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
          <caption className="sr-only">{name}</caption>
          <thead className="sticky top-0 z-10 bg-muted text-left">
            <tr>
              <th scope="col" className="w-12 border-b border-r px-2 py-1.5 text-right text-xs font-normal text-muted-foreground">
                <span className="sr-only">Row</span>#
              </th>
              {Array.from({ length: columns }, (_, c) => (
                <th key={c} scope="col" className="border-b border-r px-2 py-1.5 font-semibold whitespace-nowrap">
                  {header[c] ?? ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((row, i) => {
              const rowNumber = start + i + 1;
              return (
                <tr key={rowNumber} className="hover:bg-muted/40">
                  <th scope="row" className="border-b border-r px-2 py-1 text-right text-xs font-normal tabular-nums text-muted-foreground">
                    {numberFormat.format(rowNumber)}
                  </th>
                  {Array.from({ length: columns }, (_, c) => (
                    <td key={c} className="border-b border-r p-0">
                      {editable ? (
                        <input
                          value={row[c] ?? ""}
                          aria-label={`Row ${rowNumber}, ${header[c] || `column ${c + 1}`}`}
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(e) => setCell(start + i, c, e.target.value)}
                          className="w-full min-w-24 bg-transparent px-2 py-1 tabular-nums outline-none focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                        />
                      ) : (
                        <span className="block px-2 py-1 whitespace-pre tabular-nums">{row[c] ?? ""}</span>
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <nav aria-label="CSV pages" className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5 text-xs text-muted-foreground">
        <span className="tabular-nums" data-testid="csv-range">
          {body.length === 0
            ? "No data rows"
            : `Rows ${numberFormat.format(start + 1)}–${numberFormat.format(start + visible.length)} of ${numberFormat.format(body.length)}`}
        </span>
        {pages > 1 && (
          <span className="flex items-center gap-1">
            <Button variant="ghost" size="icon-xs" aria-label="Previous page" disabled={current === 0} onClick={() => setPage(current - 1)}>
              <ChevronLeft aria-hidden />
            </Button>
            <span className="tabular-nums">
              Page {numberFormat.format(current + 1)} of {numberFormat.format(pages)}
            </span>
            <Button variant="ghost" size="icon-xs" aria-label="Next page" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
              <ChevronRight aria-hidden />
            </Button>
          </span>
        )}
      </nav>
    </div>
  );
}
