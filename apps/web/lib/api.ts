import type { ApiError, User, WorkbenchPage } from "@arp/shared-types";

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
  if (!res.ok) throw new ApiRequestError(res.status, (await res.json()) as ApiError);
  return (await res.json()) as T;
}

export const api = {
  me: () => request<User>("/api/v1/me"),
  listWorkbenches: () => request<WorkbenchPage>("/api/v1/workbenches"),
};
