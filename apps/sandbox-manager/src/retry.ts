/**
 * Retrying the engine operations that must eventually succeed: killing a sandbox (a deadline, a cancel) and removing
 * what an execution created. Each attempt is checked against the engine's own state, never assumed, and each attempt
 * is bounded: one that never settles counts as a failed attempt, so the retries (and later callers) carry on.
 */
import type { Docker } from "./docker.ts";

export interface Backoff {
  attempts: number;
  firstDelayMs: number;
  maxDelayMs: number;
  /** An attempt that hasn't settled after this long fails. */
  attemptTimeoutMs: number;
}
export const DEFAULT_BACKOFF: Backoff = { attempts: 8, firstDelayMs: 100, maxDelayMs: 5_000, attemptTimeoutMs: 35_000 };

export class TimeoutError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `promise`, or a TimeoutError after `ms`. The underlying operation isn't cancelled; its result is ignored. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} didn't settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Runs `attempt` until it returns true, with exponential backoff; false when every attempt failed, said no or timed out. */
export async function retry(attempt: () => Promise<boolean>, backoff: Backoff = DEFAULT_BACKOFF, onError?: (e: unknown, n: number) => void): Promise<boolean> {
  let delay = backoff.firstDelayMs;
  for (let n = 1; n <= backoff.attempts; n++) {
    try {
      if (await withTimeout(attempt(), backoff.attemptTimeoutMs, `attempt ${n}`)) return true;
    } catch (e) {
      onError?.(e, n);
    }
    if (n < backoff.attempts) {
      await sleep(delay);
      delay = Math.min(delay * 2, backoff.maxDelayMs);
    }
  }
  return false;
}

/**
 * SIGKILLs the container until the engine reports it stopped or gone. Each attempt sends the kill first (a stopped or
 * gone container answers it harmlessly), so a slow state read never delays it (ticket 28); then it checks.
 */
export function killUntilStopped(docker: { kill(id: string): Promise<unknown>; running: Docker["running"] }, id: string, backoff?: Backoff, onError?: (e: unknown, n: number) => void) {
  return retry(
    async () => {
      await docker.kill(id);
      return (await docker.running(id)) !== true;
    },
    backoff,
    onError,
  );
}
