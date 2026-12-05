/**
 * Copied from `apps/sandbox-manager/src/tar.ts` (ticket 26) for the job-worker's side of the Sandbox Manager contract
 * (ticket 27): bundles in, result archives out. The two images install only their own workspace (the manager holds no
 * platform code, RA-01 C3), so the file is duplicated rather than shared; keep the copies in step.
 */
/**
 * A small streaming tar reader and writer (POSIX ustar with PAX and GNU long-name extensions), so the manager needs
 * no dependency. The reader parses the Docker archive API's output and the staging bundles the job-worker sends; it
 * reports every entry's type, so callers can refuse anything that isn't a regular file.
 */

const BLOCK = 512;

export type EntryType = "file" | "hardlink" | "symlink" | "chardev" | "blockdev" | "directory" | "fifo" | "other";

export interface TarEntry {
  name: string;
  type: EntryType;
  size: number;
  linkname: string;
  mode: number;
}

export class TarError extends Error {}

const TYPES: Record<string, EntryType> = {
  "0": "file",
  "\0": "file",
  "7": "file",
  "1": "hardlink",
  "2": "symlink",
  "3": "chardev",
  "4": "blockdev",
  "5": "directory",
  "6": "fifo",
};

/** Reads exact byte counts from an async byte stream. */
class ByteReader {
  private buffered: Buffer[] = [];
  private length = 0;
  private done = false;
  private readonly iterator: AsyncIterator<Buffer | Uint8Array | string>;

  constructor(source: AsyncIterable<Buffer | Uint8Array | string>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(n: number): Promise<void> {
    while (this.length < n && !this.done) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const chunk = typeof next.value === "string" ? Buffer.from(next.value) : Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      if (chunk.length > 0) {
        this.buffered.push(chunk);
        this.length += chunk.length;
      }
    }
  }

  /** Up to `max` bytes (at least 1 unless the stream ended), without copying more than needed. */
  async readSome(max: number): Promise<Buffer> {
    await this.fill(1);
    if (this.length === 0) return Buffer.alloc(0);
    const first = this.buffered[0]!;
    if (first.length <= max) {
      this.buffered.shift();
      this.length -= first.length;
      return first;
    }
    this.buffered[0] = first.subarray(max);
    this.length -= max;
    return first.subarray(0, max);
  }

  /** Exactly `n` bytes, or fewer only if the stream ended. */
  async read(n: number): Promise<Buffer> {
    await this.fill(n);
    const take = Math.min(n, this.length);
    const all = this.buffered.length === 1 ? this.buffered[0]! : Buffer.concat(this.buffered);
    const out = all.subarray(0, take);
    const rest = all.subarray(take);
    this.buffered = rest.length > 0 ? [rest] : [];
    this.length = rest.length;
    return out;
  }

  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      const chunk = await this.readSome(Math.min(left, 1 << 20));
      if (chunk.length === 0) throw new TarError("truncated archive");
      left -= chunk.length;
    }
  }

  async close(): Promise<void> {
    await this.iterator.return?.();
  }
}

function cString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function octal(buf: Buffer, start: number, length: number, field: string): number {
  const slice = buf.subarray(start, start + length);
  if (slice[0]! & 0x80) {
    // GNU base-256 for large numbers. Positive values only.
    if (slice[0] === 0xff) throw new TarError(`negative ${field}`);
    let value = 0;
    for (let i = 1; i < slice.length; i++) value = value * 256 + slice[i]!;
    if (!Number.isSafeInteger(value)) throw new TarError(`${field} too large`);
    return value;
  }
  const text = cString(buf, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarError(`invalid ${field}`);
  return parseInt(text, 8);
}

function checksumOk(header: Buffer): boolean {
  const stored = octal(header, 148, 8, "checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
  return sum === stored;
}

function parsePax(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) throw new TarError("invalid PAX header");
    const length = Number(data.subarray(pos, space).toString("ascii"));
    if (!Number.isSafeInteger(length) || length <= space - pos || pos + length > data.length) throw new TarError("invalid PAX record");
    const record = data.subarray(space + 1, pos + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq === -1) throw new TarError("invalid PAX record");
    records[record.slice(0, eq)] = record.slice(eq + 1);
    pos += length;
  }
  return records;
}

const MAX_META = 64 * 1024;
const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/**
 * Iterates over a tar stream's entries. For each entry the caller may consume `body` (an async iterable of exactly
 * `entry.size` bytes) or leave it; unread body bytes are skipped before the next entry.
 */
export async function* readTar(source: AsyncIterable<Buffer | Uint8Array | string>): AsyncGenerator<{ entry: TarEntry; body: AsyncIterable<Buffer> }> {
  const reader = new ByteReader(source);
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  let longLink: string | null = null;
  try {
    for (;;) {
      const header = await reader.read(BLOCK);
      if (header.length === 0) return; // tolerate a missing end-of-archive marker
      if (header.length < BLOCK) throw new TarError("truncated archive");
      if (header.every((b) => b === 0)) return;
      if (!checksumOk(header)) throw new TarError("bad header checksum");

      const flag = String.fromCharCode(header[156]!);
      let size = octal(header, 124, 12, "size");

      if (flag === "x" || flag === "g" || flag === "L" || flag === "K") {
        if (size > MAX_META) throw new TarError("extended header too large");
        const data = await reader.read(size);
        if (data.length < size) throw new TarError("truncated archive");
        await reader.skip(padding(size));
        if (flag === "x") pax = { ...pax, ...parsePax(data) };
        else if (flag === "L") longName = cString(data, 0, data.length);
        else if (flag === "K") longLink = cString(data, 0, data.length);
        continue;
      }

      const magic = header.subarray(257, 263).toString("latin1");
      // Only POSIX ustar ("ustar\0") has a name prefix; in the GNU format ("ustar ") those bytes are other fields.
      const prefix = magic === "ustar\u0000" ? cString(header, 345, 155) : "";
      let name = cString(header, 0, 100);
      if (prefix) name = `${prefix}/${name}`;
      let linkname = cString(header, 157, 100);
      if (longName !== null) name = longName;
      if (longLink !== null) linkname = longLink;
      if (pax.path !== undefined) name = pax.path;
      if (pax.linkpath !== undefined) linkname = pax.linkpath;
      if (pax.size !== undefined) {
        if (!/^\d+$/.test(pax.size)) throw new TarError("invalid PAX size");
        size = Number(pax.size);
      }
      pax = {};
      longName = null;
      longLink = null;

      const type = TYPES[flag] ?? "other";
      // Hard links, symlinks, devices, directories and FIFOs carry no data, whatever the size field says.
      const dataSize = type === "file" || type === "other" ? size : 0;
      const entry: TarEntry = { name, type, size: dataSize, linkname, mode: octal(header, 100, 8, "mode") };

      let remaining = dataSize;
      const body: AsyncIterable<Buffer> = {
        async *[Symbol.asyncIterator]() {
          while (remaining > 0) {
            const chunk = await reader.readSome(Math.min(remaining, 1 << 20));
            if (chunk.length === 0) throw new TarError("truncated archive");
            remaining -= chunk.length;
            yield chunk;
          }
        },
      };
      yield { entry, body };
      await reader.skip(remaining + padding(dataSize));
      remaining = 0;
    }
  } finally {
    await reader.close();
  }
}

/** Collects a whole entry body (small entries only). */
export async function readAll(body: AsyncIterable<Buffer>, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > max) throw new TarError("entry too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ---- Writer ----

function writeOctal(buf: Buffer, value: number, start: number, length: number) {
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1) throw new TarError("value too large for a tar header");
  buf.write(text, start, length - 1, "ascii");
  buf[start + length - 1] = 0;
}

function headerBlock(name: string, size: number, flag: string, mode: number, linkname = ""): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, mode, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, size, 124, 12);
  writeOctal(header, 0, 136, 12);
  header.fill(0x20, 148, 156);
  header.write(flag, 156, 1, "latin1");
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\u000000", 257, 8, "latin1");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += header[i]!;
  header.write(sum.toString(8).padStart(6, "0") + "\u0000 ", 148, 8, "latin1");
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
  return Buffer.from(`${length}${body}`, "utf8");
}

/** Header block(s) for one entry: a PAX header first when the name doesn't fit ustar's 100 bytes. */
export function entryHeader(name: string, size: number, options: { type?: "file" | "directory" | "symlink" | "hardlink" | "fifo" | "chardev"; mode?: number; linkname?: string } = {}): Buffer {
  const flag = { file: "0", directory: "5", symlink: "2", hardlink: "1", fifo: "6", chardev: "3" }[options.type ?? "file"];
  const mode = options.mode ?? (options.type === "directory" ? 0o755 : 0o644);
  const linkname = options.linkname ?? "";
  const blocks: Buffer[] = [];
  const needsPax = Buffer.byteLength(name) > 99 || Buffer.byteLength(linkname) > 99 || !/^[\x20-\x7e]*$/.test(name + linkname);
  if (needsPax) {
    const records = Buffer.concat([paxRecord("path", name), ...(linkname ? [paxRecord("linkpath", linkname)] : [])]);
    blocks.push(headerBlock("PaxHeader", records.length, "x", 0o644), records, Buffer.alloc(padding(records.length)));
  }
  blocks.push(headerBlock(needsPax ? name.slice(0, 99).replace(/[^\x20-\x7e]/g, "_") : name, size, flag, mode, needsPax ? "" : linkname));
  return Buffer.concat(blocks);
}

export const entryPadding = (size: number) => Buffer.alloc(padding(size));
export const END_OF_ARCHIVE = Buffer.alloc(BLOCK * 2);

/** A whole in-memory archive (tests and small bundles). */
export function buildTar(entries: Array<{ name: string; data?: Buffer | string; type?: "file" | "directory" | "symlink" | "hardlink" | "fifo" | "chardev"; linkname?: string; mode?: number }>): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.from(e.data);
    const size = (e.type ?? "file") === "file" ? data.length : 0;
    parts.push(entryHeader(e.name, size, { type: e.type ?? "file", ...(e.linkname ? { linkname: e.linkname } : {}), ...(e.mode !== undefined ? { mode: e.mode } : {}) }));
    if (size > 0) parts.push(data, entryPadding(size));
  }
  parts.push(END_OF_ARCHIVE);
  return Buffer.concat(parts);
}
