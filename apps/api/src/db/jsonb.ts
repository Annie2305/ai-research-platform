/**
 * Values going into `jsonb` columns (pi-integration §9.1 finding 7).
 *
 * PostgreSQL `jsonb` rejects two things JavaScript strings can hold: the NUL code point (`\u0000`) and unpaired
 * UTF-16 surrogates (`JSON.stringify` writes them as `\ud800`-style escapes, which `jsonb` refuses). Model output and
 * tool text can contain either. Rejecting the message would fail the run over a character, so the store replaces
 * each one, in keys and values, with U+FFFD (the Unicode replacement character) before insert, deliberately and
 * visibly. Everything else, including valid surrogate pairs (emoji), is unchanged. The in-memory run keeps the original
 * text; a resumed session sees the replacement.
 */

const NUL = /\u0000/g;
// A high surrogate not followed by a low one, or a low surrogate not preceded by a high one.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export const REPLACEMENT = "�";

export interface JsonbSafe<T> {
  value: T;
  /** How many characters were replaced. */
  replaced: number;
}

function clean(s: string, counter: { n: number }): string {
  return s
    .replace(NUL, () => (counter.n++, REPLACEMENT))
    .replace(LONE_SURROGATE, () => (counter.n++, REPLACEMENT));
}

function walk(value: unknown, counter: { n: number }): unknown {
  if (typeof value === "string") return clean(value, counter);
  if (Array.isArray(value)) return value.map((v) => walk(v, counter));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[clean(k, counter)] = walk(v, counter);
    return out;
  }
  return value;
}

/** A copy of `value` that `jsonb` accepts. */
export function jsonbSafe<T>(value: T): JsonbSafe<T> {
  const counter = { n: 0 };
  return { value: walk(value, counter) as T, replaced: counter.n };
}

/** JSON text for a `$n::jsonb` parameter. */
export const toJsonb = (value: unknown): string => JSON.stringify(jsonbSafe(value).value);

/** The same replacement for a `text` column, which rejects NUL too. */
export const safeText = (value: string): string => jsonbSafe(value).value;
