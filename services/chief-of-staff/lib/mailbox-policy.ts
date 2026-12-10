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
/** The policy the newest queued or running write was asked for; `undefined` while nothing is queued. */
let requestedPolicy: MailboxPolicy | undefined;
let pending = 0;
let tail: Promise<unknown> = Promise.resolve();
export const noteRegisteredPolicy = (policy: MailboxPolicy): void => { registeredPolicy = policy; };
/** Compared with what is already on its way when a write is queued, so "on, then off" while the first write is
 *  still running queues a second one instead of trusting the stale record. */
export const registryNeedsRefresh = (policy: MailboxPolicy): boolean =>
  pending > 0 && requestedPolicy !== undefined
    ? requestedPolicy !== policy
    : registeredPolicy === null || (registeredPolicy !== undefined && registeredPolicy !== policy);

/** Registry writes for this agent, one at a time (the start-up one included). Each reads the current switch just
 *  before it writes, so whichever write runs last carries the latest choice. The policy is noted only once
 *  `register` reports the write held; a failed write (a database briefly unavailable) leaves the registry owed, so
 *  the next catalogue resolution writes it again. Never rejects, and the caller need not await it. */
export function queueRegistryWrite(
  expected: MailboxPolicy,
  read: () => Promise<MailboxPolicy>,
  register: (policy: MailboxPolicy) => Promise<boolean | void>,
): Promise<boolean> {
  pending += 1;
  requestedPolicy = expected;
  const run = async (): Promise<boolean> => {
    let ok = false;
    try {
      let policy: MailboxPolicy;
      try { policy = await read(); } catch { policy = expected; }
      requestedPolicy = policy;
      ok = (await register(policy)) !== false;
      if (ok) registeredPolicy = policy;
    } catch { ok = false; }
    if (!ok && registeredPolicy === undefined) registeredPolicy = null;
    pending -= 1;
    if (pending === 0) requestedPolicy = undefined;
    return ok;
  };
  const job = tail.then(run, run);
  tail = job;
  return job;
}

/** The start-up registration, through the same queue. */
export const registerAtBoot = (policy: MailboxPolicy, register: () => Promise<boolean>): Promise<boolean> =>
  queueRegistryWrite(policy, async () => policy, async () => (await register()) === true);
