import { ApiRequestError } from "./api";

/** Choose a sibling name without changing the extension. */
export function copyName(name: string, taken: readonly string[], suffix = "copy"): string {
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const candidate = `${base} ${suffix}${n === 1 ? "" : ` ${n}`}${ext}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

export function fileErrorText(error: unknown, forbidden = "you don't have permission to do that."): string {
  if (error instanceof ApiRequestError && error.error.code === "forbidden") return forbidden;
  return error instanceof Error ? error.message : String(error);
}
