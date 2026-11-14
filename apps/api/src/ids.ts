import { randomBytes, randomInt } from "node:crypto";

let lastMs = 0;
let counter = 0;

/**
 * UUIDv7 (RFC 9562 §5.7): 48-bit Unix milliseconds, version 7, a 12-bit counter in `rand_a`, then 62 random bits.
 * IDs are stable and sortable by creation time (data-model.md). PostgreSQL 17 has no built-in generator.
 *
 * Monotonic within this process (RFC 9562 §6.2 method 1): IDs made in the same millisecond take the next counter
 * value, which starts at a random point below 2048 each millisecond. So "ORDER BY id" is creation order here.
 */
export function uuidv7(now: number = Date.now()): string {
  if (now > lastMs) {
    lastMs = now;
    counter = randomInt(2048);
  } else if (++counter > 0xfff) {
    lastMs += 1; // counter exhausted: borrow the next millisecond
    counter = randomInt(2048);
  }
  const b = randomBytes(16);
  b.writeUIntBE(lastMs, 0, 6);
  b[6] = 0x70 | (counter >> 8);
  b[7] = counter & 0xff;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID_RE.test(s);
