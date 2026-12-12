/**
 * Small async helpers the client needs that `@xtandard/lib` does not have (yet): an abortable
 * sleep, racing a promise against a timeout and an AbortSignal, exponential backoff with jitter,
 * and an abortable async iterator. Built on `Completer`; candidates to move into `@xtandard/lib`.
 *
 * @internal
 */
import { Completer } from "@xtandard/lib";

/** Resolves after `ms`; rejects with `signal.reason` if the signal aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return race(new Promise<void>((resolve) => setTimeout(resolve, ms)), { signal });
}

export interface RaceOptions {
  signal?: AbortSignal;
  /** Rejects with `onTimeout()` after this many ms. `0` / `undefined` / `Infinity`: no timeout. */
  timeoutMs?: number;
  onTimeout?: () => Error;
}

/**
 * Settles like `promise`, unless `signal` aborts first (rejects with its reason) or `timeoutMs`
 * passes first (rejects with `onTimeout()`). Cleans up its timer and abort listener either way.
 */
export function race<T>(promise: Promise<T>, options: RaceOptions = {}): Promise<T> {
  const { signal, timeoutMs, onTimeout } = options;
  const result = new Completer<T, unknown>();
  if (signal?.aborted) {
    result.reject(signal.reason);
    return result.promise();
  }
  const onAbort = () => result.reject(signal!.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => result.reject(onTimeout?.() ?? new Error("timed out")), timeoutMs)
      : undefined;
  promise.then(
    (value) => result.resolve(value),
    (error: unknown) => result.reject(error),
  );
  return result.promise().finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  });
}

export interface BackoffOptions {
  /** Delay before the first attempt. Default 250 ms. */
  initialDelayMs?: number;
  /** Upper bound for a single delay. Default 10 000 ms. */
  maxDelayMs?: number;
  /** Growth per attempt. Default 2. */
  factor?: number;
}

/**
 * Delay before attempt `attempt` (1-based): exponential, capped, with "equal jitter" (between half
 * and all of the exponential delay) so many clients don't reconnect in lockstep.
 */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const { initialDelayMs = 250, maxDelayMs = 10_000, factor = 2 } = options;
  const exponential = Math.min(maxDelayMs, initialDelayMs * factor ** Math.max(0, attempt - 1));
  return exponential / 2 + (Math.random() * exponential) / 2;
}

/**
 * Wraps an async iterator so that aborting `signal` ends the iteration (`done: true`, and the
 * source's `return()` is called) even while a `next()` is pending.
 */
export function abortableIterator<T>(
  source: AsyncIterator<T>,
  signal?: AbortSignal,
): AsyncIterableIterator<T> {
  let finished = false;
  const finish = async (): Promise<IteratorResult<T>> => {
    if (!finished) {
      finished = true;
      await source.return?.();
    }
    return { done: true, value: undefined };
  };
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (finished || signal?.aborted) return finish();
      try {
        const result = await race(source.next(), { signal });
        if (result.done) finished = true;
        return result;
      } catch (error) {
        if (signal?.aborted) return finish();
        throw error;
      }
    },
    return: finish,
  };
}
