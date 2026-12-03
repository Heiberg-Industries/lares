/**
 * What this agent's chosen mailbox lets it do with mail, read from the database when a session starts. One
 * answer for every door. Fails closed: no managed identity, no database, no working choice, or sending not
 * switched on with the send permission held, all mean drafts only.
 */
import { getPool } from "@lares/agent-kit/db";
import { managedIdentity } from "@lares/agent-kit/door-authority";
import { mailboxPolicyOn } from "@lares/agent-kit/agent-mailbox-store";
import type { AgentDefinition } from "@lares/agent-kit/definition";
import type { MailboxPolicy } from "@lares/agent-kit/mailbox-policy";

export async function currentMailboxPolicy(definition: AgentDefinition): Promise<MailboxPolicy> {
  try {
    if (!managedIdentity()) return "drafts-only";
    return await mailboxPolicyOn(getPool(), definition.name, definition);
  } catch { return "drafts-only"; }
}

/** The policy the agent registry's tool list was last written for. The registry shows the locked tools on the
 *  permissions board, so a switch change must reach it without a restart. `undefined`: no registration has been
 *  tried yet (or there is no database); `null`: the start-up registration failed, so the registry is still owed. */
let registeredPolicy: MailboxPolicy | null | undefined;
export const noteRegisteredPolicy = (policy: MailboxPolicy): void => { registeredPolicy = policy; };
export const registryNeedsRefresh = (policy: MailboxPolicy): boolean =>
  registeredPolicy === null || (registeredPolicy !== undefined && registeredPolicy !== policy);

/** The start-up registration. The policy is noted only once `register` reports the write held; a failed write
 *  (a database that was briefly unavailable) leaves the registry owed, so the next catalogue resolution writes
 *  it again instead of trusting a tool list that was never stored. */
export async function registerAtBoot(policy: MailboxPolicy, register: () => Promise<boolean>): Promise<boolean> {
  let ok = false;
  try { ok = (await register()) === true; } catch { ok = false; }
  if (ok) registeredPolicy = policy;
  else if (registeredPolicy === undefined) registeredPolicy = null;
  return ok;
}
