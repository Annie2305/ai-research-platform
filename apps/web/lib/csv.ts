/**
 * RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes, CRLF or LF.
 * `serializeCsv(parseCsv(text))` keeps the content; quoting is applied only where a field needs it.
 */
export interface CsvDocument {
  rows: string[][];
  /** Line ending to write back ("\r\n" when the source used CRLF). */
  eol: "\n" | "\r\n";
  /** Whether the source ended with a line break. */
  trailingNewline: boolean;
}

export function parseCsv(text: string): CsvDocument {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = /\r?\n$/.test(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return { rows, eol, trailingNewline };
}

const needsQuotes = (f: string) => /[",\r\n]/.test(f) || /^\s|\s$/.test(f);

export function serializeCsv(doc: CsvDocument): string {
  const body = doc.rows.map((r) => r.map((f) => (needsQuotes(f) ? `"${f.replace(/"/g, '""')}"` : f)).join(",")).join(doc.eol);
  return doc.trailingNewline && doc.rows.length ? body + doc.eol : body;
}
