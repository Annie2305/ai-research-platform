import { afterEach, expect, it, vi } from "vitest";
import { api, InvalidTextEncodingError } from "./api";
import { parseCsv, serializeCsv } from "./csv";

afterEach(() => vi.unstubAllGlobals());

it("keeps an Excel CSV BOM byte for byte through decoding, parsing and saving", async () => {
  const original = new TextEncoder().encode('\uFEFF名稱,值\r\n研究,一\r\n');
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(original)));

  const doc = parseCsv(await api.readVersionText("file", "version"));
  expect(doc.rows[0]).toEqual(["名稱", "值"]);
  expect(new TextEncoder().encode(serializeCsv(doc))).toEqual(original);

  doc.rows[1]![1] = "二";
  expect(new TextEncoder().encode(serializeCsv(doc))).toEqual(new TextEncoder().encode('\uFEFF名稱,值\r\n研究,二\r\n'));
});

it("rejects invalid UTF-8 instead of replacing bytes with editable text", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new Uint8Array([0xa4, 0xa4]))));
  await expect(api.readVersionText("file", "version")).rejects.toBeInstanceOf(InvalidTextEncodingError);
});

it.each([
  ['a,b\nx,1', [["a", "b"], ["x", "1"]]],
  ['a,b\r\nx,1\r\n', [["a", "b"], ["x", "1"]]],
  ['"a,b",c\n"quoted ""value""",x\n', [["a,b", "c"], ['quoted "value"', "x"]]],
  ['a,b\n"line one\nline two",x\n', [["a", "b"], ["line one\nline two", "x"]]],
  ['a,b\r\n"line one\r\nline two",x\r\n', [["a", "b"], ["line one\r\nline two", "x"]]],
  ['\uFEFFa,b\n,\n\n', [["a", "b"], ["", ""], [""]]],
  ['""', [[""]]],
  ['', []],
] as const)("preserves CSV values and round-trip semantics for %j", (source, rows) => {
  const doc = parseCsv(source);
  expect(doc.rows).toEqual(rows);
  expect(parseCsv(serializeCsv(doc))).toEqual(doc);
});

it("keeps a newline inside a final quoted field separate from a trailing record delimiter", () => {
  const doc = parseCsv('a,b\n"hello\n",x');
  expect(doc.trailingNewline).toBe(false);
  expect(serializeCsv(doc)).toBe('a,b\n"hello\n",x');
});
