/**
 * When a scheduled brief cannot go out for a reason the owner can fix, say so once, in plain words.
 *
 * Two reasons today, both decided before any gathering or model call:
 *  - the agent is shared with someone else, so a scheduled brief (always paid by the owner) is refused;
 *  - no Google account is connected, so there is no calendar or mail to brief on. A brief of
 *    "not connected" lines is worse than none.
 *
 * "Once" is the proactivity ledger's own dedupe: the notice is a `scheduled` initiation with a fixed
 * item key per reason, so after it has been sent the gate answers "already seen" and sends nothing.
 * A notice the gate holds back (quiet hours) is not spent and is tried again at the next brief.
 * It is plain text, no model: a refused or unpaid model call is the very thing being reported.
 */
import type { InitiationOutcome } from "./initiation.js";
import type { Routed } from "./delivery.js";
import { sendText } from "./delivery-send.js";
import { briefNominalTime } from "./recurrence.js";
import { withTimeout } from "./timeout.js";

/** A check that stalls (a cold mailbox cache, a slow database) must not hold the brief: it counts as unknown. */
export const BRIEF_CHECK_TIMEOUT_MS = 10_000;

export type BriefBlockKey = "shared-agent" | "no-google";
export interface BriefBlock { key: BriefBlockKey; text: string }

const TEXT: Record<BriefBlockKey, string> = {
  "shared-agent":
    "Your scheduled briefs did not go out. This agent is shared with someone else, and a scheduled brief is " +
    "always paid by you, so a shared agent sends none. They will start once the agent is yours alone. " +
    "I will not repeat this message.",
  "no-google":
    "Your scheduled briefs did not go out. No Google account is connected to this agent yet, so there is " +
    "no calendar or mail to brief you on. Connect one and the briefs start on their own. " +
    "I will not repeat this message.",
};

export const briefNoticeItemKey = (key: BriefBlockKey): string => `brief-notice/${key}`;

/**
 * What stops the brief from being sent, or null. The shared-agent reason comes first: connecting
 * Google does not fix it. A check that itself fails answers null, so a database hiccup never
 * silences a brief that would have gone out.
 */
export async function briefBlock(deps: {
  ownerAlone: () => Promise<boolean>;
  /** The three-state answer of `googleConnectionStatus()`: only a definite "none" blocks. */
  googleStatus: () => Promise<"connected" | "none" | "unknown">;
}): Promise<BriefBlock | null> {
  try {
    if (!(await withTimeout(deps.ownerAlone(), BRIEF_CHECK_TIMEOUT_MS, "brief-notice: shared-agent check"))) return { key: "shared-agent", text: TEXT["shared-agent"] };
  } catch (e) {
    console.warn("brief-notice: could not check whether this agent is shared — treating it as not shared", e);
  }
  try {
    if ((await withTimeout(deps.googleStatus(), BRIEF_CHECK_TIMEOUT_MS, "brief-notice: Google status check")) === "none") return { key: "no-google", text: TEXT["no-google"] };
  } catch (e) {
    console.warn("brief-notice: could not check for a connected Google account — treating it as connected", e);
  }
  return null;
}

/** Send the notice through the gate (so once, and never into quiet hours). The gate sees the brief's
 *  nominal minute, so a notice due inside quiet hours is dropped, not sent late. Never throws. */
export async function tellOwnerOnce(
  routed: Pick<Routed, "gate" | "door" | "target" | "inbox">,
  block: BriefBlock,
  at: { now: Date; tz: string },
  schedule: string,
): Promise<InitiationOutcome | null> {
  const itemKey = briefNoticeItemKey(block.key);
  try {
    return await routed.gate(
      { cls: "scheduled", itemKey, now: briefNominalTime(at.now, at.tz), tz: at.tz },
      () => sendText(routed as Routed, block.text, { itemKey, title: "Briefs not sent" }),
    );
  } catch (e) {
    console.error(`${schedule}: could not send the "${block.key}" notice — will try again at the next brief`, e);
    return null;
  }
}
