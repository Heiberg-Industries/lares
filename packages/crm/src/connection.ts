/**
 * Which CRM, if any, this installation is connected to. THE one function: every caller that needs
 * to know (the session's tool list, the connections text, the routing pass) asks here, so none of
 * them carries a CRM's variable names. Adding a CRM means one more case in `connectedCrmId`.
 *
 * No network call and no key is read: it answers "is it connected", never "is it healthy".
 */
import { existsSync } from "node:fs";

import { CrmUnavailableError } from "./errors.js";

/** The id of a CRM adapter. One CRM per installation. */
export type CrmId = "twenty";

/** What anyone is told when there is none. Plain words, never a file or variable name. */
export const NO_CRM_CONNECTED = "no CRM is connected";

/** A CRM call was made with no CRM connected. A kind of "unavailable", so callers that already handle that stay as they were. */
export class CrmNotConnectedError extends CrmUnavailableError {
  constructor() {
    super(NO_CRM_CONNECTED);
    this.name = "CrmNotConnectedError";
  }
}

export function connectedCrmId(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): CrmId | null {
  // The key is a file the box mounts; a key given directly in the environment (as the sync service accepts) counts too.
  const hasKey = Boolean(env["TWENTY_KEY"]?.trim()) || fileExists(env["TWENTY_KEY_FILE"] ?? "/run/secrets/twenty-key");
  if (env["TWENTY_BASE_URL"]?.trim() && hasKey) return "twenty";
  return null;
}
