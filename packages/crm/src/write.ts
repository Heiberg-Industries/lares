/**
 * The ONE neutral write helper. Every adapter sends every mutation through `crmWrite`, whatever
 * the vendor's client looks like. The write-shape lint (packages/agent-kit/src/write-shape-lint.ts)
 * treats a call to it as a write, and flags a vendor client's mutation made anywhere else.
 *
 * It keeps one rule in one place: an error that leaves a write is a CRM error with no key and no
 * full address in its text, so a caller can show it to the owner as it stands.
 */
import { CrmNotFoundError, CrmUnavailableError } from "./errors.js";

/** Anything that looks like a bearer token or a full address is cut from error text. */
function scrub(text: string): string {
  return text
    .replace(/https?:\/\/[^\s"')]+/gi, "[address]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [hidden]");
}

export async function crmWrite<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (err instanceof CrmUnavailableError || err instanceof CrmNotFoundError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new CrmUnavailableError(scrub(message), err);
  }
}
