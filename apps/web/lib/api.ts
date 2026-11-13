import type { ApiError, User, Workbench, WorkbenchPage } from "@arp/shared-types";

/** Typed client for the platform API. Types are generated from platform-api.openapi.yaml (AR-11.5). */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly error: ApiError,
  ) {
    super(error.message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(res.status, body ?? { code: "internal", message: `HTTP ${res.status}`, request_id: "" });
  }
  return (await res.json()) as T;
}

export const api = {
  me: () => request<User>("/api/v1/me"),
  listWorkbenches: () => request<WorkbenchPage>("/api/v1/workbenches"),
  getWorkbench: (id: string) => request<Workbench>(`/api/v1/workbenches/${encodeURIComponent(id)}`),
  createWorkbench: (name: string) => request<Workbench>("/api/v1/workbenches", { method: "POST", body: JSON.stringify({ name }) }),
  renameWorkbench: (id: string, name: string) =>
    request<Workbench>(`/api/v1/workbenches/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
};
