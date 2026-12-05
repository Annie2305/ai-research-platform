/** Domain errors the HTTP layer maps to the contract `Error` envelope (AR-11.3). */

export class NotFound extends Error {}
export class Forbidden extends Error {}
export class ValidationFailed extends Error {
  /** Optional `details` for the error envelope, e.g. `{ field: "file_refs" }` like the real API. */
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}
/**
 * 409. `version_conflict` for stale `expected_version`, `conflict` for name clashes (PR-5.6),
 * `run_active` / `context_exceeded` for message admission (PR-3.3, PR-3.8), `run_terminal` for cancelling a finished run, `not_cancellable` for a simulation that refuses cancellation (ticket 22).
 */
export class Conflict extends Error {
  constructor(
    readonly code: "conflict" | "version_conflict" | "run_active" | "context_exceeded" | "run_terminal" | "not_cancellable",
    message: string,
    /** Optional `details` for the error envelope, e.g. `{ grant_id }` for an existing grant, like the real API. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

