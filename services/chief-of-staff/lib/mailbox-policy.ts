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
 *  permissions board, so a switch change must reach it without a restart. */
let registeredPolicy: MailboxPolicy | undefined;
export const noteRegisteredPolicy = (policy: MailboxPolicy): void => { registeredPolicy = policy; };
export const registryNeedsRefresh = (policy: MailboxPolicy): boolean => registeredPolicy !== undefined && registeredPolicy !== policy;
