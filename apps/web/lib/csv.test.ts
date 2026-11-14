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
