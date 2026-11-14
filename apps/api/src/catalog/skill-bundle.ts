import { gunzipSync } from "node:zlib";

/**
 * Skill bundles (ADR-021, D-07): a `.tar.gz` with `SKILL.md` (Agent Skills frontmatter) and optional text resources,
 * at the archive root or inside one top-level folder. Text only: a resource that isn't valid UTF-8 or contains NUL is
 * rejected. No archive library: a bounded reader for the ustar format that `tar` writes.
 *
 * Frontmatter: `name` (the skill ID), `description`, `allowed-tools` (space- or comma-separated, or a YAML list) and
 * the version as `version` or `metadata.version` (semver).
 */
export interface SkillBundle {
  skillId: string;
  version: string;
  name: string;
  description: string;
  allowedTools: string[];
  body: string;
  resources: Record<string, string>;
}

export class BundleError extends Error {}

const MAX_UNPACKED_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 200;

interface TarFile {
  path: string;
  data: Buffer;
}

function readTar(archive: Buffer): TarFile[] {
  const files: TarFile[] = [];
  let offset = 0;
  let longName: string | undefined;
  let total = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const str = (start: number, len: number) => header.subarray(start, start + len).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(str(124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new BundleError("corrupt archive header");
    const type = str(156, 1) || "0";
    const prefix = str(345, 155);
    let path = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    longName = undefined;
    const data = archive.subarray(offset + 512, offset + 512 + size);
    if (data.length < size) throw new BundleError("truncated archive");
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x" || type === "g") {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      if (m && type === "x") longName = m[1];
      continue;
    }
    if (type === "5") continue; // directory
    if (type !== "0" && type !== "\0") throw new BundleError(`unsupported archive entry type for ${path} (links and devices are not allowed)`);
    path = path.replace(/^\.\//, "");
    if (path.startsWith("/") || path.split("/").includes("..")) throw new BundleError(`unsafe path in archive: ${path}`);
    // macOS tar adds AppleDouble files; they're metadata, not content.
    if (path.split("/").some((p) => p.startsWith("._")) || path.includes("__MACOSX/")) continue;
    total += size;
    if (total > MAX_UNPACKED_BYTES) throw new BundleError("bundle is too large when unpacked");
    files.push({ path, data: Buffer.from(data) });
    if (files.length > MAX_FILES) throw new BundleError(`bundle has more than ${MAX_FILES} files`);
  }
  return files;
}

function text(file: TarFile): string {
  if (file.data.includes(0)) throw new BundleError(`${file.path} is binary; skill resources must be text (D-07)`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(file.data);
  } catch {
    throw new BundleError(`${file.path} is not valid UTF-8; skill resources must be text (D-07)`);
  }
}

/** A small YAML subset: `key: value`, `key:` followed by `- item` lines or one level of `  child: value`. */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseFrontmatter(src: string): Record<string, unknown> {
  // Null-prototype objects and a key denylist: frontmatter keys must never reach Object.prototype.
  const out: Record<string, unknown> = Object.create(null);
  const key = (k: string) => {
    if (FORBIDDEN_KEYS.has(k)) throw new BundleError(`SKILL.md frontmatter key not allowed: ${k}`);
    return k;
  };
  let current: string | undefined;
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2");
  for (const raw of src.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const item = /^\s+-\s+(.*)$/.exec(raw);
    if (item && current) {
      const list = Array.isArray(out[current]) ? (out[current] as string[]) : [];
      list.push(unquote(item[1]!));
      out[current] = list;
      continue;
    }
    const child = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw);
    if (child && current) {
      const obj = typeof out[current] === "object" && !Array.isArray(out[current]) && out[current] ? (out[current] as Record<string, string>) : Object.create(null);
      obj[key(child[1]!)] = unquote(child[2]!);
      out[current] = obj;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw);
    if (!kv) throw new BundleError(`SKILL.md frontmatter line not understood: ${raw.trim()}`);
    current = key(kv[1]!);
    out[current] = kv[2]!.trim() === "" ? undefined : unquote(kv[2]!);
  }
  return out;
}

export function parseSkillBundle(archive: Buffer): SkillBundle {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES + 1024 * 1024 });
  } catch {
    throw new BundleError("bundle must be a gzip-compressed tar archive");
  }
  const files = readTar(tar);
  const skillMd = files.filter((f) => /^([^/]+\/)?SKILL\.md$/.test(f.path));
  if (skillMd.length !== 1) throw new BundleError("bundle must contain exactly one SKILL.md at its root or in one top-level folder");
  const root = skillMd[0]!.path.slice(0, -"SKILL.md".length);
  const md = text(skillMd[0]!);
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md);
  if (!fm) throw new BundleError("SKILL.md must start with YAML frontmatter between --- lines");
  const meta = parseFrontmatter(fm[1]!);
  const body = fm[2]!.trim();
  const skillId = String(meta.name ?? "");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(skillId)) throw new BundleError("frontmatter name must be lowercase letters, digits and hyphens (it is the skill ID)");
  const description = String(meta.description ?? "").trim();
  if (!description) throw new BundleError("frontmatter description is required");
  const metadata = (typeof meta.metadata === "object" && meta.metadata ? meta.metadata : {}) as Record<string, string>;
  const version = String(meta.version ?? metadata.version ?? "");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new BundleError("frontmatter version (or metadata.version) must be semver, for example 1.0.0");
  const toolsRaw = meta["allowed-tools"];
  const allowedTools = (Array.isArray(toolsRaw) ? toolsRaw : String(toolsRaw ?? "").split(/[\s,]+/)).map((t) => String(t).trim()).filter(Boolean);
  for (const t of allowedTools) if (!/^[a-z][a-z0-9_]{2,47}$/.test(t)) throw new BundleError(`allowed-tools entry is not a tool name: ${t}`);
  if (!body) throw new BundleError("SKILL.md has no body");
  const resources: Record<string, string> = {};
  for (const f of files) {
    if (f === skillMd[0] || !f.path.startsWith(root)) continue;
    resources[f.path.slice(root.length)] = text(f);
  }
  return { skillId, version, name: skillId, description, allowedTools: [...new Set(allowedTools)].sort(), body, resources };
}
