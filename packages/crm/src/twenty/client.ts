/**
 * Generic Twenty CRM REST helpers.
 *
 * REST base `{baseUrl}/rest`, `Authorization: Bearer <apiKey>`. Only the generic verbs live
 * here — domain-specific methods (people/companies/notes/opportunities) import this shared
 * plumbing.
 *
 * A caller must never conflate "Twenty is unreachable" with "Twenty said no such
 * record" — `CrmUnavailableError` (network failure, non-404 HTTP error,
 * misconfiguration) is always distinct from `CrmNotFoundError` (a real 404).
 */
import { readFileSync } from "node:fs";

import { crmWrite } from "../write.js";
import { CrmNotConnectedError } from "../connection.js";
import {
  CrmNotAuthorisedError,
  CrmNotFoundError,
  CrmRateLimitedError,
  CrmUnavailableError,
} from "../errors.js";

const DEFAULT_KEY_FILE = "/run/secrets/twenty-key";

// Callers like meeting_followup_send run this AFTER the mail has
// already gone out, sequentially over several recipients — a hung Twenty must not be able to
// stall the model turn (or, on the autonomous path, the schedule tick behind it) whose real
// work is already done. A bounded timeout, not a retry: a slow/down Twenty should fail fast
// and let each caller's own containment (log-and-continue) take over, not spend a multiple of
// this budget retrying a backend that already isn't answering.
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** Read on every call, same reasoning as `readApiKey`/`restBase` below — and the override
 *  hook a test needs to prove "rejects within the timeout" without a real 15s wait. Unset in
 *  every real deployment, so production always gets the 15s default. */
function requestTimeoutMs(): number {
  const raw = process.env["TWENTY_REQUEST_TIMEOUT_MS"];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REQUEST_TIMEOUT_MS;
}

/** Read on every call, never at module scope — `eve build` has no secrets (matches
 *  `agent/channels/slack.ts`'s `readSecret`). */
function readApiKey(): string {
  const path = process.env["TWENTY_KEY_FILE"] ?? DEFAULT_KEY_FILE;
  let value: string;
  try {
    value = readFileSync(path, "utf8").trim();
  } catch (error) {
    // A missing key file means no CRM was ever connected: say that, not a file problem.
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new CrmNotConnectedError();
    throw new CrmUnavailableError("Twenty API key file is not readable");
  }
  if (value.length === 0) throw new CrmUnavailableError("Twenty API key file is empty");
  return value;
}

function restBase(): string {
  const url = process.env["TWENTY_BASE_URL"];
  if (!url) throw new CrmNotConnectedError();
  return `${url.replace(/\/+$/, "")}/rest`;
}

/** A 429 is retried this many times (so 3 tries in all) before it surfaces as `CrmRateLimitedError`. */
const RATE_LIMIT_RETRIES = 2;
/** Longest single wait honouring `Retry-After`; the default when the header is absent. A scan that
 *  needs a longer pause defers instead of sitting inside a request. */
const RATE_LIMIT_MAX_WAIT_MS = 5_000;
const RATE_LIMIT_DEFAULT_WAIT_MS = 1_000;

let sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
/** Test seam: replace the real wait so a rate-limit test does not sleep. Pass undefined to restore. */
export function setTwentySleep(fn?: (ms: number) => Promise<void>): void {
  sleep = fn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
}

function retryAfterSeconds(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function request<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
  const apiKey = readApiKey();
  const url = `${restBase()}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(requestTimeoutMs()),
      });
    } catch (err) {
      throw new CrmUnavailableError(
        `Twenty ${method} ${path} — network error: ${(err as Error).message}`,
        err,
      );
    }
    if (res.status !== 429) break;
    const after = retryAfterSeconds(res);
    if (attempt >= RATE_LIMIT_RETRIES) {
      const text = await res.text().catch(() => "");
      throw new CrmRateLimitedError(`Twenty ${method} ${path} → 429 ${text.slice(0, 160)}`, after);
    }
    await res.text().catch(() => "");
    await sleep(after === null ? RATE_LIMIT_DEFAULT_WAIT_MS : Math.min(after * 1000, RATE_LIMIT_MAX_WAIT_MS));
  }
  if (res.status === 404) throw new CrmNotFoundError(path);
  if (res.status === 401 || res.status === 403) {
    throw new CrmNotAuthorisedError(`Twenty ${method} ${path} → ${res.status} the key was refused`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new CrmUnavailableError(`Twenty ${method} ${path} → ${res.status} ${text.slice(0, 160)}`);
  }
  return (await res.json()) as T;
}

export function twentyGet<T = unknown>(path: string): Promise<T> {
  return request<T>("GET", path);
}

export function twentyPost<T = unknown>(path: string, body: unknown): Promise<T> {
  return crmWrite(() => request<T>("POST", path, body));
}

export function twentyPatch<T = unknown>(path: string, body: unknown): Promise<T> {
  return crmWrite(() => request<T>("PATCH", path, body));
}
