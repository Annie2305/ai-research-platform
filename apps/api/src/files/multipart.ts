import { validationFailed } from "../errors.ts";

/**
 * A streaming `multipart/form-data` reader (RFC 7578, RFC 2046 §5.1.1) for file uploads, so a 50 MiB file never sits
 * in memory whole (audit #2). Parts are yielded in order: a field's value is collected; a file's content is an async
 * iterable that must be consumed (or abandoned) before the next part is read. Everything that isn't file content
 * (preamble, delimiter lines, part headers, field values) shares one small budget; the epilogue after the closing
 * delimiter is never read. Anything malformed or over budget is a 422.
 */
export type MultipartPart =
  | { kind: "field"; name: string; value: string }
  | { kind: "file"; name: string; content: AsyncIterable<Uint8Array> };

const CRLF = Buffer.from("\r\n");
/** Largest header block of one part. */
export const MAX_HEADER_BYTES = 16 * 1024;
/** All non-file bytes of one request together (the old buffered parser allowed 64 KiB beyond the file). */
export const MAX_NON_FILE_BYTES = 64 * 1024;
const malformed = () => validationFailed("Malformed multipart upload");
const tooMuch = () => validationFailed("Multipart upload has too much non-file content");

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/**
 * Parses `type *( OWS ";" OWS name "=" ( token / quoted-string ) )` left to right (RFC 9110 §5.6.6), so a `;` or
 * `name=` inside a quoted value is never mistaken for a parameter. Names are lower-cased; a repeated one is malformed.
 */
export function parseParameterized(value: string): { type: string; params: Map<string, string> } {
  let i = 0;
  const ows = () => { while (value[i] === " " || value[i] === "\t") i++; };
  const token = () => {
    const start = i;
    while (i < value.length && /[!#$%&'*+.^_`|~0-9A-Za-z/-]/.test(value[i]!)) i++;
    return value.slice(start, i);
  };
  ows();
  const type = token().toLowerCase();
  if (!type) throw malformed();
  const params = new Map<string, string>();
  for (;;) {
    ows();
    if (i >= value.length) break;
    if (value[i] !== ";") throw malformed();
    i++;
    ows();
    if (i >= value.length) break; // a trailing ";"
    const name = token().toLowerCase();
    if (!name || !TOKEN.test(name) || value[i] !== "=") throw malformed();
    i++;
    let v: string;
    if (value[i] === '"') {
      i++;
      v = "";
      for (;;) {
        if (i >= value.length) throw malformed();
        const c = value[i++]!;
        if (c === '"') break;
        if (c === "\\") { if (i >= value.length) throw malformed(); v += value[i++]; } else v += c;
      }
    } else {
      v = token();
      if (!v || !TOKEN.test(v)) throw malformed();
    }
    if (params.has(name)) throw malformed();
    params.set(name, v);
  }
  return { type, params };
}

export function multipartBoundary(contentType: string | undefined): string {
  const { type, params } = parseParameterized(contentType ?? "");
  const boundary = params.get("boundary");
  if (type !== "multipart/form-data" || !boundary || boundary.length > 70 || /\s$/.test(boundary)) throw malformed();
  return boundary;
}

export async function* multipartParts(body: AsyncIterable<Uint8Array>, boundary: string): AsyncGenerator<MultipartPart> {
  const source = body[Symbol.asyncIterator]();
  // The body is read as if it began with CRLF, so the first delimiter looks like every other one.
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  let buf: Buffer = Buffer.from(CRLF);
  let ended = false;
  let budget = MAX_NON_FILE_BYTES;
  const spend = (n: number) => { budget -= n; if (budget < 0) throw tooMuch(); };
  const more = async () => {
    if (ended) return false;
    const next = await source.next();
    if (next.done) { ended = true; return false; }
    buf = buf.length ? Buffer.concat([buf, next.value]) : Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
    return true;
  };
  /** Content up to the next delimiter, in chunks; leaves `buf` just after the delimiter. `count` charges the budget. */
  async function* untilDelimiter(count: boolean): AsyncGenerator<Buffer> {
    for (;;) {
      const at = buf.indexOf(delimiter);
      if (at >= 0) {
        if (count) spend(at);
        if (at > 0) yield buf.subarray(0, at);
        buf = buf.subarray(at + delimiter.length);
        return;
      }
      // Keep a tail that could be the start of a delimiter split across chunks.
      const safe = buf.length - (delimiter.length - 1);
      if (safe > 0) {
        if (count) spend(safe);
        const out = buf.subarray(0, safe);
        buf = buf.subarray(safe);
        yield out;
      }
      if (!(await more())) throw malformed();
    }
  }

  for await (const _preamble of untilDelimiter(true)) { /* discarded, but counted */ }
  for (;;) {
    // The rest of the delimiter line: "--" for the close, then optional transport padding, then CRLF (or the end).
    let eol: number;
    while ((eol = buf.indexOf(CRLF)) < 0) {
      if (buf.length > 256) throw malformed();
      if (!(await more())) { eol = buf.length; break; }
    }
    const line = buf.subarray(0, eol).toString("latin1");
    spend(eol + 2);
    const closing = line.startsWith("--");
    if (!/^[ \t]*$/.test(closing ? line.slice(2) : line)) throw malformed();
    if (closing) return; // the epilogue is never read
    if (eol === buf.length) throw malformed(); // a part delimiter needs its CRLF
    buf = buf.subarray(eol + 2);

    // Part headers end at an empty line.
    let headerEnd: number;
    for (;;) {
      headerEnd = buf.subarray(0, 2).equals(CRLF) ? 0 : buf.indexOf("\r\n\r\n");
      if (headerEnd >= 0) break;
      if (buf.length > MAX_HEADER_BYTES || !(await more())) throw buf.length > MAX_HEADER_BYTES ? tooMuch() : malformed();
    }
    if (headerEnd > MAX_HEADER_BYTES) throw tooMuch();
    const head = buf.subarray(0, headerEnd).toString("latin1");
    const consumed = headerEnd === 0 ? 2 : headerEnd + 4;
    spend(consumed);
    buf = buf.subarray(consumed);
    const lines = head.split("\r\n");
    // RFC 7578 §4.7: senders must not use Content-Transfer-Encoding; an encoded part (base64, quoted-printable) would
    // otherwise be stored as its encoded text.
    const encoding = lines.find(l => /^content-transfer-encoding\s*:/i.test(l));
    if (encoding && !/^(binary|8bit|7bit)$/i.test(encoding.slice(encoding.indexOf(":") + 1).trim())) throw validationFailed("Content-Transfer-Encoding is not supported");
    const disposition = lines.find(l => /^content-disposition\s*:/i.test(l));
    if (!disposition) throw malformed();
    const { type, params } = parseParameterized(disposition.slice(disposition.indexOf(":") + 1));
    const name = params.get("name");
    if (type !== "form-data" || name === undefined) throw malformed();
    if (params.has("filename") || params.has("filename*")) {
      const content = untilDelimiter(false);
      let done = false;
      yield { kind: "file", name, content: (async function* () { yield* content; done = true; })() };
      if (!done) for await (const _ of content) { /* drained */ }
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of untilDelimiter(true)) chunks.push(chunk);
      yield { kind: "field", name, value: Buffer.concat(chunks).toString("utf8") };
    }
  }
}
