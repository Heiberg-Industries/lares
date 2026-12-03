-- 043_access_hash.sql: an edit to only how an agent talks no longer ends its open web chats.
--
-- `agent_definitions.access_hash` is the fingerprint of everything a conversation's access depends on
-- (`accessHashOf` in the agent kit): the definition hash without its talk-only parts. A capture of a
-- notes area records the same fingerprint in `session_access_hash`. Both are nullable: a row written
-- before this file has none, and is then judged by the whole hash exactly as before.
--
-- The access revision moves when the status changes, when both the access hash and the whole hash change,
-- or when the old access hash is empty and the whole hash changes. The first start after upgrade only
-- fills the empty column (the hash is unchanged), so it ends nothing.
--
-- A save that moves the access hash but not the whole hash changed only a "run without asking" switch:
-- the whole hash leaves those switches out. It ends the agent's open web chats directly, and leaves the
-- access revision where it is. A stored outside-tool token is pinned to the whole hash and that revision
-- (ADR-0036 rule 7), so moving the revision would make every switch on or off cut the agent off from the
-- tool until the token was sent again.
--
-- SAFE TO RUN AGAIN. Needs only objects the baseline and files 013 and 014 create.
BEGIN;
ALTER TABLE agent_definitions ADD COLUMN IF NOT EXISTS access_hash text CHECK (access_hash IS NULL OR access_hash ~ '^[a-f0-9]{64}$');
ALTER TABLE console_vault_source_captures ADD COLUMN IF NOT EXISTS session_access_hash text CHECK (session_access_hash IS NULL OR session_access_hash ~ '^[a-f0-9]{64}$');
CREATE OR REPLACE FUNCTION invalidate_definition_agent_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     OR (OLD.access_hash IS NOT NULL AND NEW.access_hash IS DISTINCT FROM OLD.access_hash AND NEW.hash IS DISTINCT FROM OLD.hash)
     OR (OLD.access_hash IS NULL AND NEW.hash IS DISTINCT FROM OLD.hash) THEN
    UPDATE agent_access SET revision=nextval('resource_access_revision_seq') WHERE agent_name=NEW.name;
  ELSIF OLD.access_hash IS NOT NULL AND NEW.access_hash IS DISTINCT FROM OLD.access_hash THEN
    UPDATE console_session_bindings SET revoked_at=clock_timestamp() WHERE agent=NEW.name AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS definition_agent_access_guard ON agent_definitions;
CREATE TRIGGER definition_agent_access_guard AFTER UPDATE OF hash,access_hash,status ON agent_definitions FOR EACH ROW EXECUTE FUNCTION invalidate_definition_agent_access();
COMMIT;
