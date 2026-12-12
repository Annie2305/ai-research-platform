// Public surface of the generated contract types (AR-11.5).
// The OpenAPI documents in docs/api are the source of truth; regenerate with `npm run generate`.
import type { components, paths } from "./generated/platform-api.ts";

export type { paths as PlatformPaths, components as PlatformComponents } from "./generated/platform-api.ts";
export type { paths as SimulatorPaths, components as SimulatorComponents } from "./generated/simulator-service.ts";
export type { paths as SandboxManagerPaths, components as SandboxManagerComponents } from "./generated/sandbox-manager.ts";

type Schemas = components["schemas"];

export type ApiError = Schemas["Error"];
export type ErrorCode = Schemas["Error"]["code"];
export type User = Schemas["User"];
export type Role = Schemas["Role"];
export type Workbench = Schemas["Workbench"];
export type WorkbenchPage = Schemas["WorkbenchPage"];
export type Member = Schemas["Member"];
export type ResourceGrant = Schemas["ResourceGrant"];
export type Folder = Schemas["Folder"];
export type File = Schemas["File"];
export type FileVersion = Schemas["FileVersion"];
export type FolderListing = Schemas["FolderListing"];
export type TrashItem = Schemas["TrashItem"];
export type TrashListing = Schemas["TrashListing"];
export type ContentUrl = Schemas["ContentUrl"];
export type Session = Schemas["Session"];
export type TranscriptEntry = Schemas["TranscriptEntry"];
export type AgentRun = Schemas["AgentRun"];
export type RunEvent = Schemas["RunEvent"];
export type WorkbenchEvent = Schemas["WorkbenchEvent"];
export type Job = Schemas["Job"];
export type JobError = Schemas["JobError"];
export type Simulation = Schemas["Simulation"];
export type PythonExecution = Schemas["PythonExecution"];
export type AgentRunCancellation = Schemas["AgentRunCancellation"];

export type ApiPath = keyof paths;

export { DEV_SEED } from "./dev-seed.ts";
