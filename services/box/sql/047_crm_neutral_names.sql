-- The CRM is named by its role, not its product: capability `crm`, home `crm`, tools `crm_*`.
-- This file rewrites the rows that live only in the database. Agent definition files and their
-- database copies are rewritten by the keeper at start-up, through its normal save path.
-- Safe to run twice: every statement matches only rows that still carry an old name.
BEGIN;
SET LOCAL lares.actor = 'upgrade';

-- Waiting CRM approval cards expire: no card under an old name can be answered after the rename.
UPDATE approval_asks SET answered_at = now(), outcome = 'expired', answered_via = 'upgrade'
 WHERE answered_at IS NULL AND tool LIKE 'twenty\_%' ESCAPE '\';
-- Waiting track cards whose link still carries the old home expire too, before the link is rewritten.
UPDATE approval_asks SET answered_at = now(), outcome = 'expired', answered_via = 'upgrade'
 WHERE answered_at IS NULL
   AND request_id IN (SELECT request_id FROM route_proposal_approval_links WHERE home = 'twenty');

-- Proposals, links and standing facts: the home is the role.
UPDATE route_proposals SET home = 'crm' WHERE home = 'twenty';
UPDATE route_proposal_approval_links SET home = 'crm' WHERE home = 'twenty';
UPDATE standing_facts SET route_home = 'crm' WHERE route_home = 'twenty';

-- Levels the owner set. The two folded tools keep their level on the board's tools; the rest follow the new names.
-- A row the owner already set under the new key wins.
CREATE TEMP TABLE crm_ratchet_map ON COMMIT DROP AS
SELECT agent, capability AS old_capability, action AS old_action, level, updated_by, updated_at,
       'crm' AS capability,
       CASE action
         WHEN 'twenty_create_opportunity' THEN 'track_add_item'
         WHEN 'twenty_set_stage' THEN 'track_move_item'
         WHEN '' THEN ''
         ELSE regexp_replace(action, '^twenty_', 'crm_')
       END AS action
  FROM ratchet WHERE capability = 'twenty';

-- The old rows stay: an agent whose definition change is still pending keeps running on the old runtime
-- until it moves to the new definition, and it still reads them. The keeper removes an agent's old rows
-- once that agent has moved.
INSERT INTO ratchet(agent, capability, action, level, updated_by, updated_at)
SELECT agent, capability, action, level, updated_by, updated_at FROM crm_ratchet_map
ON CONFLICT (agent, capability, action) DO NOTHING;

COMMIT;
