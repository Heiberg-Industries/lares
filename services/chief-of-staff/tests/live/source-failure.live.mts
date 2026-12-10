/**
 * tests/live/source-failure.live.mts — what Google and Slack REALLY answer when they refuse, and
 * which reason `lib/source-failure.ts` gives for it.
 *
 * Run by hand from services/chief-of-staff, whenever the classifier changes:
 *   RUN_SOURCE_FAILURE_LIVE=1 pnpm exec tsx tests/live/source-failure.live.mts
 *
 * Needs no account: the refusals are forced with made-up tokens. Optional, for the two refusals
 * that need a real OAuth client (use a throwaway account):
 *   GOOGLE_LIVE_CLIENT_ID, GOOGLE_LIVE_CLIENT_SECRET      adds a made-up refresh token (invalid_grant)
 *   GOOGLE_LIVE_DRAFT_ONLY_REFRESH_TOKEN                  adds a send with a drafts-only token (403, scope)
 *
 * Prints the case, the HTTP status or Slack code, the reason given and the reason expected. No token
 * and no account detail is printed. A rate-limit 403 cannot be forced safely and is not probed.
 */
import { google } from "googleapis";

import { classifySourceFailure, type SourceFailureReason } from "../../lib/source-failure.js";
import { SlackApiError } from "../../lib/slack-source.js";

if (process.env["RUN_SOURCE_FAILURE_LIVE"] !== "1") throw new Error("Manual opt-in required");

let wrong = 0;
async function probe(name: string, expected: SourceFailureReason, call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
    wrong += 1;
    console.log(`${name}: NOT REFUSED (expected ${expected})`);
  } catch (err) {
    const e = err as { status?: unknown; code?: unknown; response?: { status?: unknown } };
    const got = classifySourceFailure(err);
    if (got !== expected) wrong += 1;
    console.log(`${name}: status=${String(e.response?.status ?? e.status ?? e.code ?? "none")} reason=${got} expected=${expected}`);
  }
}

await probe("slack, made-up token", "sign-in", async () => {
  const res = await fetch("https://slack.com/api/auth.test", { headers: { Authorization: "Bearer xoxp-made-up" } });
  const data = (await res.json()) as { ok: boolean; error?: string };
  if (!data.ok) throw new SlackApiError(data.error ?? "unknown", "auth.test");
});

await probe("gmail, made-up access token", "sign-in", async () => {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: "made-up" });
  await google.gmail({ version: "v1", auth }).users.getProfile({ userId: "me" });
});

// A 403 that is not about the sign-in's access: Google's answer to a caller it cannot identify at all.
await probe("calendar, no credentials", "service-error", async () => {
  await google.calendar({ version: "v3" }).events.list({ calendarId: "primary" });
});

const { GOOGLE_LIVE_CLIENT_ID: id, GOOGLE_LIVE_CLIENT_SECRET: secret, GOOGLE_LIVE_DRAFT_ONLY_REFRESH_TOKEN: draftOnly } = process.env;
if (id && secret) {
  const client = (token: string) => {
    const auth = new google.auth.OAuth2(id, secret);
    auth.setCredentials({ refresh_token: token });
    return auth;
  };
  await probe("google, made-up refresh token", "sign-in", () => client("made-up").getAccessToken());
  if (draftOnly) {
    await probe("gmail, send with a drafts-only token", "sign-in", async () => {
      const raw = Buffer.from("To: nobody@example.com\r\nSubject: probe\r\n\r\nprobe").toString("base64url");
      await google.gmail({ version: "v1", auth: client(draftOnly) }).users.messages.send({ userId: "me", requestBody: { raw } });
    });
  }
}

console.log(wrong === 0 ? "all as expected" : `${wrong} case(s) differ from what the code assumes`);
process.exitCode = wrong === 0 ? 0 : 1;
