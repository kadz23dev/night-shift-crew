export interface RetryNotice {
  attempt: number;
  delayMs: number;
  error: string;
}

export type RetryObserver = (notice: RetryNotice) => void | Promise<void>;

export interface RetryOptions {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  shouldRetry(error: unknown): boolean;
  retryAfterMs?(error: unknown): number | undefined;
  onRetry?(notice: RetryNotice): void | Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown failure.";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  options: RetryOptions
): Promise<T> {
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === options.attempts || !options.shouldRetry(error)) {
        throw error;
      }
      const exponentialDelay = Math.min(
        options.maxDelayMs,
        options.baseDelayMs * 2 ** (attempt - 1)
      );
      const serverDelay = options.retryAfterMs?.(error);
      const delayMs = Math.max(
        exponentialDelay,
        serverDelay !== undefined && Number.isFinite(serverDelay)
          ? Math.max(0, serverDelay)
          : 0
      );
      await options.onRetry?.({
        attempt: attempt + 1,
        delayMs,
        error: errorMessage(error)
      });
      await delay(delayMs);
    }
  }
  throw new Error("Retry loop ended without a result.");
}

export function isRetryableApiError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return true;
  }
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  const status = error.status;
  const rateLimited = "rateLimited" in error && error.rateLimited === true;
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status === 403 && rateLimited === true)
  );
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? undefined : Math.max(0, retryAt - Date.now());
}

export function formatRetryNotice(notice: RetryNotice): string {
  return `Retry attempt ${notice.attempt} in ${Math.ceil(notice.delayMs / 1000)}s after: ${notice.error}`;
}
