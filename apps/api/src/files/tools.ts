import Ajv from "ajv";
import type { PlatformTool } from "@arp/agent-runtime";
import { ApiProblem } from "../errors.ts";
import { pathSegments, type Files } from "./files.ts";

export const FILE_TOOL_IDS = ["list_files", "read_file", "write_file", "search_files"] as const;
export type FileToolId = typeof FILE_TOOL_IDS[number];
export interface FileToolContext {
  files: Files; userId: string; workbenchId: string; runId?: string;
  /** Versions whose full SHA-256 this run has verified; shared by the run's file tools (AR-8.10, AR-8.16). Later
   * `read_file` calls on them fetch only the requested range. Without it, every read verifies. */
  verifiedVersions?: Set<string>;
}
const str = { type: "string" };
const int = (minimum: number, maximum?: number) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const parameters: Record<FileToolId, Record<string, unknown>> = {
  list_files: { type: "object", additionalProperties: false, properties: { path: str, include_shared: { type: "boolean" }, cursor: str, limit: int(1, 200) } },
  read_file: { type: "object", additionalProperties: false, oneOf: [{ required: ["path"] }, { required: ["file_id"] }], properties: { file_id: str, path: str, version: int(1), offset: int(0), max_bytes: int(1, 65536) } },
  write_file: { type: "object", required: ["path", "content"], additionalProperties: false, properties: { path: str, content: { type: "string", maxLength: 1024 * 1024 }, expected_version: int(0) } },
  search_files: { type: "object", required: ["query"], additionalProperties: false, properties: { query: { type: "string", minLength: 1, maxLength: 200 }, include_shared: { type: "boolean" }, limit: int(1, 100) } },
};
const descriptions: Record<FileToolId, string> = {
  list_files: "List files and folders in this workbench by logical path. With include_shared, also the files and folders other workbenches shared with it (read-only; read them by file_id).",
  read_file: "Read a file version in this workbench, or a shared file by file_id. Text reads are bounded; binary files return a summary.",
  write_file: "Write UTF-8 text at a logical path in this workbench, creating folders and an immutable version.",
  search_files: "Search file names and paths in this workbench (with include_shared, also in files shared with it, read-only).",
};
const ajv = new Ajv({ strict: false });
const validators = Object.fromEntries(FILE_TOOL_IDS.map(id => [id, ajv.compile(parameters[id])]));

export function fileTool(name: FileToolId, context?: FileToolContext): PlatformTool {
  return {
    name, label: name, version: "1.0.0", description: descriptions[name], parameters: parameters[name], replay: name === "write_file" ? "never" : "safe",
    execute: async (args, invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        if (!validators[name]!(args)) throw new ApiProblem(422, "validation_failed", "Invalid file tool arguments");
        if (!context) throw new Error("File tool context missing");
        const { files, userId: user, workbenchId: wb } = context;
        let result: Record<string, unknown>;
        if (name === "write_file") {
          const content = Buffer.from(args.content as string, "utf8");
          if (content.length > 1024 * 1024) throw new ApiProblem(413, "payload_too_large", "Text exceeds 1 MiB");
          const v = await files.write(user, wb, args.path as string, content, args.expected_version as number | undefined, context.runId ? { kind: "agent_run", ref: context.runId } : undefined);
          result = { file_id: v.file_id, version_id: v.id, version: v.version, path: (await files.get(user, v.file_id!)).path };
        } else if (name === "read_file") {
          // By file_id (pinned attachments, earlier reads) a deleted file's versions stay readable; by path only live files.
          const byId = args.file_id !== undefined;
          const file = await files.find(user, wb, args as { path?: string; file_id?: string }, byId);
          // Every check of this read is scoped to the run's workbench, like `find` (review round 2).
          const { version } = await files.version(user, file.id!, args.version === undefined ? {} : { number: args.version as number }, byId, wb);
          // Only the requested range is fetched (audit #6). The whole version is verified by a streamed hash on its
          // first read in this run; the run's later reads of it trust that check.
          const verify = !context.verifiedVersions?.has(version.id!);
          const offset = (args.offset as number | undefined) ?? 0;
          const end = Math.max(offset, Math.min(version.size!, offset + ((args.max_bytes as number | undefined) ?? 65536)));
          let text: string;
          const textType = version.media_type?.startsWith("text/") || ["application/json", "image/svg+xml"].includes(version.media_type!);
          if (textType) {
            // Slices may bisect a multi-byte codepoint; the offsets always describe original bytes.
            text = (await files.readRange(user, file.id!, version.id!, offset, end - offset, verify, wb)).bytes.toString("utf8");
          } else {
            if (verify) await files.verify(user, file.id!, version.id!, wb);
            text = `${version.media_type}, ${version.size} bytes (binary)`;
          }
          context.verifiedVersions?.add(version.id!);
          if (context.runId) await files.recordAgentRead(context.runId, wb, version.id!);
          const truncated = textType && end < version.size!;
          result = { file_id: file.id, version_id: version.id, version: version.version, media_type: version.media_type, size: version.size, sha256: version.sha256, offset, content: text, truncated, ...(truncated ? { next_offset: end } : {}) };
        } else if (name === "search_files") {
          const matches = await files.search(user, wb, args.query as string, (args.limit as number | undefined) ?? 20, args.include_shared === true);
          // A shared file's source workbench is never named to the model (agent-tools.md: `shared_from: "redacted"`).
          result = { matches: matches.map(f => ({ path: f.path, file_id: f.id, latest_version: f.latest_version, media_type: f.media_type, ...(f.shared ? { shared_from: "redacted" } : {}) })) };
        } else {
          const path = (args.path as string | undefined) ?? "/";
          // With include_shared, a path under a shared folder lists that folder (in the owning workbench), not ours.
          const sharedListing = args.include_shared === true ? await files.listSharedPath(user, wb, path) : undefined;
          const listing = sharedListing ?? await files.listPath(user, wb, path);
          const from = sharedListing ? { shared_from: "redacted" } : {};
          const entries: Record<string, unknown>[] = [...listing.folders!.map(f => ({ kind: "folder", path: f.path, folder_id: f.id, ...from })), ...listing.files!.map(f => ({ kind: "file", path: f.path, file_id: f.id, latest_version: f.latest_version, media_type: f.media_type, ...from }))];
          if (args.include_shared === true && !sharedListing && pathSegments(path).length === 0) {
            // PR-5.9: the resources granted to this workbench or the user (active grants only), after this workbench's own.
            // Folders at their advertised paths (a granted workbench root as /shared/<grant id>).
            const shared = await files.shared(user, wb);
            entries.push(...(await files.sharedFolders(user, wb)).map(f => ({ kind: "folder", path: f.path, folder_id: f.id, shared_from: "redacted" })), ...shared.files!.map(f => ({ kind: "file", path: f.path, file_id: f.id, latest_version: f.latest_version, media_type: f.media_type, shared_from: "redacted" })));
          }
          const start = args.cursor === undefined ? 0 : Number(Buffer.from(args.cursor as string, "base64url").toString());
          if (!Number.isSafeInteger(start) || start < 0 || (args.cursor !== undefined && Buffer.from(String(start)).toString("base64url") !== args.cursor)) throw new ApiProblem(422, "validation_failed", "Invalid cursor");
          const end = start + ((args.limit as number | undefined) ?? 100);
          result = { entries: entries.slice(start, end), next_cursor: end < entries.length ? Buffer.from(String(end)).toString("base64url") : null };
        }
        return { text: JSON.stringify(result), details: result };
      } catch (error) {
        if (error instanceof ApiProblem) return { text: JSON.stringify({ code: error.code, message: error.message }), isError: true, details: { code: error.code } };
        if (invocation.signal?.aborted) throw error;
        // Internal storage/SQL errors must never leak physical identifiers into the model or transcript.
        return { text: JSON.stringify({ code: "internal", message: "File operation failed" }), isError: true, details: { code: "internal" } };
      }
    },
  };
}
