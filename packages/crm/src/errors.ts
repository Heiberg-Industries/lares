/**
 * The CRM contract's error kinds (ADR-0019: down, not authorised, rate limited) plus not found.
 *
 * A caller must never mistake "the CRM is unreachable" for "the CRM has no such record":
 * `CrmUnavailableError` (network failure, non-404 HTTP error, misconfiguration) is always distinct
 * from `CrmNotFoundError` (a real 404). Messages name a path or a record, never a key or a full
 * address.
 */
export class CrmUnavailableError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "CrmUnavailableError";
  }
}

/** The CRM refused the credential (HTTP 401 or 403). A kind of "unavailable", so every caller that
 *  already handles `CrmUnavailableError` behaves as before. */
export class CrmNotAuthorisedError extends CrmUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "CrmNotAuthorisedError";
  }
}

/**
 * HTTP 429. A kind of "unavailable", but distinct so a scheduled scan can DEFER and resume rather
 * than fail. A 429 is rejected before any work is done, so retrying it is safe for writes too.
 */
export class CrmRateLimitedError extends CrmUnavailableError {
  constructor(
    message: string,
    readonly retryAfterSeconds: number | null,
  ) {
    super(message);
    this.name = "CrmRateLimitedError";
  }
}

export class CrmNotFoundError extends Error {
  constructor(readonly path: string) {
    super(`CRM: not found — ${path}`);
    this.name = "CrmNotFoundError";
  }
}
