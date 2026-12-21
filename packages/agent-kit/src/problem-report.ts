/**
 * "Report this": the one place that knows what a problem report may hold, and how its link is built.
 *
 * The agent drafts a GitHub issue for the public repository's bug form; the PERSON reads the exact
 * text and clicks the link. Nothing here calls the network: the result is a string.
 *
 * WHAT A REPORT MAY CONTAIN IS AN ALLOWLIST, NOT A SCRUB. The diagnostics block is built from a
 * fixed set of named fields (`DIAGNOSTIC_FIELDS`): the release, the part that failed, and the names
 * of failing checks. A field nobody listed cannot reach the draft, whatever the caller passes in.
 * The few free-text fields (what happened, expected, steps) are what the person told the agent;
 * they are cleaned of secret-shaped strings, email addresses and long digit runs as a second line,
 * and the person reads them before sending. They are never filled from logs or stored messages.
 */
import { looksLikeSecret } from "./secret-shaped.js";

/** The public repository the bug form lives in. The only place its name is written. */
export const REPORT_REPOSITORY = "Heiberg-Industries/lares";
/** The issue form the link opens (`.github/ISSUE_TEMPLATE/<file>`). */
export const REPORT_TEMPLATE = "bug_report.yml";
/** Browsers and GitHub refuse very long links; stay well under. */
export const MAX_LINK_LENGTH = 6000;

export const REPORT_AREAS = ["chat", "slack", "telegram", "console", "update", "other"] as const;
export type ReportArea = (typeof REPORT_AREAS)[number];

const AREA_SAYS: Readonly<Record<ReportArea, string>> = {
  chat: "web chat",
  slack: "Slack door",
  telegram: "Telegram door",
  console: "console page",
  update: "update",
  other: "other",
};

/** Every diagnostic that may appear in a report. Nothing else is ever added. */
export const DIAGNOSTIC_FIELDS = ["release", "area", "failingChecks"] as const;

export const RELEASE_UNKNOWN = "release unknown";
const CHECK_ID = /^[a-z][a-z0-9_.-]{0,39}$/;
const MAX_CHECKS = 8;
const MAX_FIELD = 1200;

export interface ProblemReportInput {
  readonly title: string;
  readonly whatHappened: string;
  readonly expected: string;
  readonly steps?: string | undefined;
  readonly area?: ReportArea | undefined;
  readonly failingChecks?: readonly string[] | undefined;
  /** The running release; absent when it cannot be read. */
  readonly release?: string | undefined;
}

export interface ProblemReport {
  readonly title: string;
  readonly version: string;
  readonly environment: string;
  readonly reproduction: string;
  readonly expected: string;
  readonly actual: string;
  readonly diagnostics: string;
  /** The text the person is shown before anything is sent. */
  readonly text: string;
  readonly link: string;
  /** True when the draft was shortened to fit the link. */
  readonly cut: boolean;
}

const EMAIL = /[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[A-Za-z]{2,}/g;
const URL_WITH_LOGIN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s@]+@\S+/gi;
const LONG_DIGITS = /\d[\d\s().-]{7,}\d/g;
const REDACTED = "[removed]";

/** Second line of defence for free text the person typed. Not what makes the report safe: the allowlist is. */
function keyLike(word: string): boolean {
  const joined = word.replace(/[_-]/g, "");
  return looksLikeSecret(word) || (joined.length >= 20 && /^[A-Za-z0-9]+$/.test(joined) && /[A-Za-z]/.test(joined) && /[0-9]/.test(joined));
}

export function cleanFreeText(text: string): string {
  // Secret-shaped runs first: the digit rule below would otherwise eat the tail of a key and hide it.
  // Runs of letters, digits and _ - are checked one by one, so `api_key=<token>` and JSON are covered too.
  const words = text.replace(/[A-Za-z0-9][A-Za-z0-9_-]*/g, (run) => {
    const bare = run.replace(/-+$/, "");
    return keyLike(bare) ? REDACTED : run;
  });
  return words.replace(URL_WITH_LOGIN, REDACTED).replace(EMAIL, REDACTED).replace(LONG_DIGITS, REDACTED).trim();
}

function field(text: string | undefined, max = MAX_FIELD): string {
  const cleaned = cleanFreeText((text ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ""));
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function releaseOf(release: string | undefined): string {
  const r = (release ?? "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(r) && !keyLike(r) ? r : RELEASE_UNKNOWN;
}

/** The diagnostics block, built only from the allowlisted fields. */
export function diagnosticsBlock(input: Pick<ProblemReportInput, "release" | "area" | "failingChecks">): string {
  const area = (REPORT_AREAS as readonly string[]).includes(input.area ?? "") ? (input.area as ReportArea) : "other";
  const checks = [...new Set((input.failingChecks ?? []).filter((id) => typeof id === "string" && CHECK_ID.test(id) && !keyLike(id)))].slice(0, MAX_CHECKS);
  return [
    `release: ${releaseOf(input.release)}`,
    `area: ${AREA_SAYS[area]}`,
    `failing checks: ${checks.length > 0 ? checks.join(", ") : "none reported"}`,
  ].join("\n");
}

function linkFor(fields: Readonly<Record<string, string>>): string {
  const query = new URLSearchParams({ template: REPORT_TEMPLATE, ...fields });
  return `https://github.com/${REPORT_REPOSITORY}/issues/new?${query.toString()}`;
}

/** Build the draft and the pre-filled link. Never sends anything. */
export function buildProblemReport(input: ProblemReportInput): ProblemReport {
  const area = (REPORT_AREAS as readonly string[]).includes(input.area ?? "") ? (input.area as ReportArea) : "other";
  const base = {
    title: field(input.title, 120) || "Problem report",
    version: releaseOf(input.release),
    environment: `Self-hosted Lares installation. Affected part: ${AREA_SAYS[area]}.`,
    reproduction: field(input.steps) || "Not described.",
    expected: field(input.expected) || "Not described.",
    actual: field(input.whatHappened) || "Not described.",
    diagnostics: diagnosticsBlock(input),
  };
  const build = (b: typeof base) => linkFor({ title: `[Bug]: ${b.title}`, version: b.version, environment: b.environment,
    reproduction: b.reproduction, expected: b.expected, actual: b.actual, diagnostics: b.diagnostics });
  let current = base;
  let cut = false;
  let link = build(current);
  // Shorten the free-text fields, longest first, until the link fits.
  while (link.length > MAX_LINK_LENGTH) {
    cut = true;
    const keys = ["reproduction", "expected", "actual"] as const;
    const longest = keys.reduce((a, b) => (current[b].length > current[a].length ? b : a));
    const value = current[longest];
    if (value.length <= 20) break;
    current = { ...current, [longest]: `${value.slice(0, Math.max(20, Math.floor(value.length * 0.75)) - 1)}…` };
    link = build(current);
  }
  const text = [
    `Title: [Bug]: ${current.title}`,
    `Version: ${current.version}`,
    `Environment: ${current.environment}`,
    `Steps to reproduce:\n${current.reproduction}`,
    `Expected behavior:\n${current.expected}`,
    `Actual behavior:\n${current.actual}`,
    `Diagnostics:\n${current.diagnostics}`,
    ...(cut ? ["(Shortened to fit the link.)"] : []),
  ].join("\n\n");
  return { ...current, text, link, cut };
}

/** What the person is told after the draft. */
export const REPORT_NEXT_STEP =
  "Nothing has been sent. Read the text above. This is a public report: tell me to change anything that is private. When you are happy, open the link: GitHub shows the form filled in, you tick the privacy box and press submit yourself.";
