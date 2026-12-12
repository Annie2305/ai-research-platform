import type { ApiError, ErrorCode } from "@arp/shared-types";

/** A failure that maps to the contract's `Error` envelope (AR-11.3). */
export class ApiProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    /** Sent as the envelope's `retryable` when set. */
    readonly retryable?: boolean,
  ) {
    super(message);
  }
}

/**
 * A refusal by the central authorisation module (`authorize`): 404 for a non-member, 403 for a member whose role
 * doesn't allow the action. Audited as an authorisation denial (AR-13.4), like every `forbidden`.
 */
export class AccessDenied extends ApiProblem {
  constructor(status: 403 | 404, readonly workbenchId: string, readonly action: string, message?: string, details?: Record<string, unknown>) {
    super(status, status === 404 ? "not_found" : "forbidden", message ?? (status === 404 ? "Not found" : "Not allowed"), details);
  }
}
/** Whether a failure is an authorisation denial: one from `authorize`, or any `forbidden`. */
export const isDenial = (e: unknown): e is ApiProblem => e instanceof AccessDenied || (e instanceof ApiProblem && e.code === "forbidden");

/** Inaccessible and non-existent resources are indistinguishable (AR-11.3). */
export const notFound = () => new ApiProblem(404, "not_found", "Not found");
/** The caller can read the resource, but the action is denied. */
export const forbidden = (message = "Not allowed") => new ApiProblem(403, "forbidden", message);
export const unauthenticated = (message = "Authentication required") => new ApiProblem(401, "unauthenticated", message);
export const validationFailed = (message: string, details?: Record<string, unknown>) => new ApiProblem(422, "validation_failed", message, details);

export function envelope(code: ErrorCode, message: string, requestId: string, details?: Record<string, unknown>): ApiError {
  return details ? { code, message, request_id: requestId, details } : { code, message, request_id: requestId };
}
