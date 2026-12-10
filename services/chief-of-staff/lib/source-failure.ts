/**
 * Why a source (mail, calendar, Slack) could not be read, as one of a FIXED list of plain reasons.
 *
 * The reason is chosen in code from the error that was caught and is what a brief says. Raw error
 * text never reaches the model or the message: it goes to the log only, through
 * `logSourceFailure`, together with the source and the reason.
 *
 * The morning and the evening message both build their wording from here, so the same failure
 * reads the same in both.
 */
import { GoogleConfigError } from "@lares/agent-kit/google-auth";
import { GoogleUnenrolledError } from "./google-orgs.js";
import { SlackApiError, SlackNotConfiguredError, SlackUnenrolledError } from "./slack-source.js";
import { TimeoutError } from "./timeout.js";
import { errorDetail } from "./error-detail.js";

export type SourceFailureReason = "timeout" | "sign-in" | "not-set-up" | "service-error" | "other";

export type SourceName = "Calendar" | "Email" | "Slack";

/** The words a message uses for each reason. The only place they are written. */
export const SOURCE_FAILURE_PHRASE: Record<SourceFailureReason, string> = {
  timeout: "it took too long",
  "sign-in": "the sign-in was refused or has expired",
  "not-set-up": "it is not set up",
  "service-error": "the service answered with an error",
  other: "for a reason not named here",
};

const SIGN_IN_TEXT = /invalid_grant|invalid_token|invalid_auth|not_authed|token_revoked|token_expired|account_inactive|unauthori[sz]ed|unauthenticated|(?:token|access|grant|credentials?)[^.\n]{0,40}(?:revoked|expired|refused)|\b401\b/i;
const SCOPE_REFUSED_TEXT = /insufficient[ _]?(?:authentication )?(?:permissions?|scopes?)|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i;
const SERVICE_ERROR_TEXT = /\b(?:5\d\d|429)\b|rate.?limit|service unavailable|bad gateway|ratelimited|internal_error|fatal_error|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i;

function statusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  for (const v of [e.status, e.response?.status, e.code]) {
    const n = typeof v === "string" && /^\d{3}$/.test(v) ? Number(v) : v;
    if (typeof n === "number" && n >= 100 && n < 600) return n;
  }
  return undefined;
}

export function classifySourceFailure(err: unknown): SourceFailureReason {
  if (err instanceof TimeoutError) return "timeout";
  if (
    err instanceof GoogleConfigError ||
    err instanceof GoogleUnenrolledError ||
    err instanceof SlackNotConfiguredError ||
    err instanceof SlackUnenrolledError ||
    (err instanceof Error && /^no calendar could be read: /.test(err.message))
  ) {
    return "not-set-up";
  }
  if (err instanceof Error && err.name === "TimeoutError") return "timeout";
  const status = statusOf(err);
  if (status === 401) return "sign-in";
  if (err instanceof SlackApiError && /^(invalid_auth|not_authed|token_revoked|token_expired|account_inactive)$/.test(err.code)) {
    return "sign-in";
  }
  const detail = errorDetail(err);
  // Google also answers 403 for a rate limit or a switched-off API, so a 403 is a refused sign-in
  // only when it says the sign-in lacks the access.
  if (status === 403) return SCOPE_REFUSED_TEXT.test(detail) ? "sign-in" : "service-error";
  if (SIGN_IN_TEXT.test(detail)) return "sign-in";
  if (status !== undefined && (status >= 500 || status === 429)) return "service-error";
  if (err instanceof SlackApiError || SERVICE_ERROR_TEXT.test(detail)) return "service-error";
  return "other";
}

/** The one plain line for a Google source ("Email could not be read this time: it took too long"). */
export function sourceGapText(source: SourceName, reason: SourceFailureReason): string {
  if (reason === "not-set-up") return `${source} not connected`;
  if (reason === "other") return `${source} could not be read this time`;
  return `${source} could not be read this time: ${SOURCE_FAILURE_PHRASE[reason]}`;
}

/** Slack's line in the morning message. */
export function slackGapLine(reason: SourceFailureReason | undefined): string {
  if (!reason || reason === "other" || reason === "not-set-up") {
    return "Slack obligations could not be read this morning — Gmail only.";
  }
  return `Slack obligations could not be read this morning (${SOURCE_FAILURE_PHRASE[reason]}) — Gmail only.`;
}

/** The log line for a failed source: the source, the reason and the full error detail. */
export function logSourceFailure(context: string, source: SourceName, reason: SourceFailureReason, err: unknown): void {
  console.error(`${context}: source=${source} reason=${reason}\n${errorDetail(err)}`);
}
