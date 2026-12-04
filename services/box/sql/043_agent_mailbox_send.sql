-- 043_agent_mailbox_send.sql: the owner can let an agent SEND mail from its chosen mailbox.
--
-- WHAT THIS IS. One switch on the agent's mailbox choice, off by default. Only the agent's owner
-- changes it, from the console (`PgAgentMailboxStore.setSend`). While it is off the agent only
-- writes drafts, exactly as before. Turning it on also needs the Google account to have been
-- connected with the send permission; without that the agent still only writes drafts.
--
-- WHAT IT DOES NOT CHANGE. No row is rewritten: every existing choice gets `false`. No credential
-- is stored here. Each email and each invite still gets its own approval card.
--
-- SAFE TO RUN AGAIN.
BEGIN;
ALTER TABLE agent_account_bindings ADD COLUMN IF NOT EXISTS send_allowed boolean NOT NULL DEFAULT false;
COMMIT;
