# ADR 0033 — One console form for connector keys and addresses

**Date:** 2026-11-30
**Status:** Accepted
**Supersedes:** —
**Amends / reconciles:** ADR-0019 (typed connectors, test before saving) and ADR-0032 (one chief of staff). Neither is withdrawn. This record adds one shared way for the console to set a connector's key and address, and says which connectors use it.

## In plain language

1. On a fresh install the owner cannot connect some services from the console. Karakeep (bookmarks), the Readability worker (clean text for the digest), the CRM and Alerts show only a status. Their address and key are server files the owner edits by hand.
2. The main AI key is changed with a server command.
3. This record gives all of them one shared way. Each connector declares which fields it needs and how its Check works. Adding a connector then means a small piece of configuration, not a new page or a new kind of secrets handling.
4. Before any key is saved, the console checks it. A key that fails the check is never stored.
5. If a change cannot be completed, the previous working key and address are put back automatically.

## Context

Connectors are declared as host-custody in the integration manifest (ADR-0019). The console already sets one key, Notion's, through its own machinery: apply, disconnect, grant and revoke, with a journal, a roll-back to the previous key and a recovery command. That machinery is Notion-only.

Addresses are written once at install. Changing one means editing server files and changing the outside-network rules the egress firewall builds from them. The main AI key is a root-owned file that a host command replaces and then restarts the gateway for. The console has no host access by design, so it cannot do that swap itself.

Five connectors need the same thing: Karakeep, Readability, the CRM, Alerts (once the signals work ships) and the main AI key. Alerts has three keys, a publishing token, a reading token and an admin token, and the form saves, checks, puts back and disconnects them together. The owner agreed one shared design for all five, so that each later connector is a small change rather than a new page.

## Scope

Exactly five connectors use this form:

- Karakeep (kept, but not on the tested path: its Check and bookmark sync have only run against fixtures, and its live probe is committed but unrun)
- Readability
- the CRM
- Alerts
- the main AI key

Out of scope:

- Notion. Its existing machinery stays unchanged. Folding it in is a later decision.
- Slack, Telegram, per-agent shared-gateway keys, Google and Microsoft clients, and outside (MCP) tools.
- The connections layout and the models and keys page, which host this form but are decided elsewhere.

Anti-goals:

- A key that can be read from the console or appears in any log.
- A failed save that leaves a connector, or every agent, broken until someone runs a server command.
- A new page or a new secrets mechanism for each connector.

## Decision

### Who and what

1. **Only the owner sets or changes keys and addresses.** The check is the same in the console and in the keeper. Admins and members see the status only (ADR-0030).
2. **Only addresses on a route the egress firewall can reach may be set from the console.** A public address must be https, on port 443, with a dotted DNS name (item 11). A private-network address (RFC 1918, link-local, `.local` or `.lan` names, or a bare host name) may use http or https on its own port, and is accepted with a visible warning that says the address is on the owner's own network. Any other shape is rejected at validation, before Check, with a plain line that says why.
3. **The form has the same parts for every connector:** an address (if the connector has one), one or more keys (if it has any), a **Check** button, a **Save** button, and a line "Last changed <date> by <person>". A saved key is never shown again. The owner can only **Replace** or **Disconnect** it.

### Check before save

4. **Save is disabled until Check passes** with the values in the form. Check makes one harmless call for each key, each on the route that key authenticates, such as a who-am-I or health request, and it reaches the address when the connector has one. Save requires every call to pass. No call sends the owner's data. For a key that a service reads only at startup (the Readability token and the Alerts tokens read by the Atlas daemon), the form's Check tests reachability only, and Save does not test the key either. Save writes the candidate beside the current value and restarts the service with it. If the restart fails, Save puts the previous value back and restarts the service again, and the row reports the failure. A key the service then refuses is not caught; the service refuses requests until the correct key is saved. A form that is closed after Check changes nothing. A failed check changes nothing and shows one plain line that names the key or address that failed, either "could not reach the service" or "reached the service, but the key was refused".

### Taking effect

5. **A change takes effect at once.** Saving writes the values, updates the egress rules, and restarts only the parts that use the connector. The row shows "Restarting…".
6. **If a restart fails, the keeper restores the previous key and address by itself** and tells the owner that it did so. No recovery command is needed.
7. **An agent in the middle of a reply finishes that reply first** (up to two minutes), then restarts.
8. **Main AI key:** the same form. Before saving, the form warns: "Your agents pause for about a minute while this changes." The keeper cannot write the root-owned key file or restart the gateway itself, so a small host-side helper does that swap and restart, following the same put-back rule. The same helper runs the Check for this key: one call to the provider's fixed base URL, made with the candidate before the swap. The keeper's allow-list has no route to the provider, so the keeper does not run this Check, and the keeper's egress rules do not change for this key. The existing terminal command stays available.

### Logging

9. **Each change is logged** with who, when, which connector, which field (address, key or disconnect) and the result. A key value is never logged. An address host may be logged.

### Network

10. **Private addresses are open to the whole server, on that one address and port only.** A private destination can only be reached today through a directly listed exception in the firewall. This is accepted because there is one chief of staff with its helpers (ADR-0032). Per-agent private rules are a later decision if one is ever needed.
11. **Two egress paths.** A public address uses the existing host rule (https, port 443, dotted DNS name). A private address uses a keeper-owned direct-destination entry for its port. Plain http is allowed only on that path.
12. **The keeper's check route is temporary.** A check that must reach a new address uses a rule that is removed by a cleanup that always runs after that Check, whether it passed, failed or timed out (the equivalent of a `finally` block). Removal at keeper startup is only a backstop for a rule stranded by a crash. A Check never leaves a widened rule behind.

### Shape of the solution

13. **One declaration per connector.** Each one names its fields (an address with its setting name, and one or more keys, each with its secret file), its consumers, and a Check, one call per key, run by the keeper (the main AI key's Check is run by the host helper, item 8), that returns one of: ok, unreachable, refused or unexpected. Each call has a timeout and one fixed path.
14. **Keys stay files** under the host secrets directory. Their mounts do not change.
15. **Addresses move into a keeper-owned state file** in the keeper's data directory. It survives upgrades and is readable before the database is. The install-time values are the starting point until the first save from the console. The egress list and the compose render read the four address settings (Karakeep, Readability, the CRM and Alerts) from this file. The main AI key has no address setting: its gateway address is not editable from the console.
16. **Consumers.** The Readability connector is used by agents that hold the matching capability, and by the Readability worker itself, which reads its token at startup. The CRM connector is used by agents that hold the matching capability, plus the CRM sync service. Karakeep is used by agents whose definition binds its key file, and saving it from the console also mounts its key file in every chief of staff agent (restart, egress rule and hold as for any consumer); Disconnect removes the mount again, and the row says Connected only when an agent has the key mounted. The Alerts tokens are used by every agent whose definition binds them, by the Atlas daemon and Notion sync (which read the publishing token once, at startup), and by the console for the reading and admin tokens. Each declaration lists all of its consumers. A save restarts every consumer that reads a changed value; agents reuse the keeper's existing per-agent restart, and services without one get a restart added.
17. **Save steps,** in order: owner check; validation (the address shapes in item 2; no credentials in the URL; length limits; each key that is non-empty, has a length limit and contains no line breaks); Check with the new values; keep the previous key and address beside the new ones; save each affected consumer's log to the keeper's data directory; write, rebuild egress and recreate or restart consumers; on success, delete the previous values and log the change. On any failure, restore the previous values, rebuild, restart and log "put back". If the restore itself fails, the connector shows "Not working" with one line, and that does not block other connectors. Saves run one at a time across all connectors. A global transaction lock covers the state-file write, the egress rebuild and the consumer restarts. Each save re-reads the state file inside the lock, so it never writes over another connector's address or marker. A second save waits for the lock, and is refused with "another change is in progress" after 60 seconds. Rollback and startup reconciliation take the same lock.

   **Crash recovery.** Before the first write, the keeper records a durable phase marker for that connector in its state file (written to a temporary file and renamed into place, so a half-written file is never read). The marker moves from `saving` to `committed` only after the new values are written, the egress rules are rebuilt and every consumer has restarted successfully. It is cleared only after the cleanup in the last step finishes. Docker's automatic start at host boot is turned off for every container that reads a connector, so none starts before reconciliation. The keeper starts them afterwards, and a container not yet started shows "Waiting for keeper". On startup, before any consumer is started, the keeper reads each marker:
   - `saving` means the save was interrupted. The keeper restores the previous key and address, rebuilds, restarts consumers and logs "put back".
   - `committed` means only the cleanup was interrupted. The keeper finishes the cleanup, keeps the new values and logs the change.

   Any other state is reported as "Not working" for that connector, and the other connectors start as normal.
18. **Disconnect** is the same journaled transaction as a save, with empty new values. It writes the same phase marker, removes every key file and the address, rebuilds egress and restarts consumers. Any failure puts the previous values back, and startup reconciliation (above) applies the same rules. The previous values are deleted only after the cleanup, and then the capability reports "not connected". Disconnect does not apply to the main AI key or to Readability: the gateway and the Readability worker refuse to start without their token, so neither has a "not connected" state. The console offers only Replace for them.
19. **Logging** uses the keeper's existing owner-action trail. A new trail is added only if none exists.

## Approaches considered

1. **A new, simple keeper setting for these five connectors; Notion unchanged. Chosen.** It is the smallest change, and it does not touch the working Notion form.
2. **Generalise Notion's journal and recovery machinery for everything.** Rejected for now. It reworks working code, and it would bring the journal and recovery command to connectors that have no per-agent grants.
3. **The console writes the files itself.** Rejected. The console has no host access by design, and this would give it that access.

## Consequences

- Each later connector (Karakeep, Readability, the CRM, the main AI key, Alerts once signals ships) becomes a declaration plus its Check, not a new page.
- The install guide gains a section on connecting optional services once this form exists.
- Any Check that calls a third-party API ships with a live probe, `tests/live/<api>.live.mts`, that is run by hand. A fixture alone does not prove what the API does.
- The private-address exception widens what the whole server can reach, on one address and port. It is recorded here so that it is a known choice, not an accident.
- Notion's machinery stays as it is. Two key-handling paths will exist until a later decision folds them together.

## Amendment 2026-12-03 — the CRM row has a "which CRM" choice

The CRM row on the form (ADR-0038) adds one choice to the parts in item 3: which CRM is connected (for example Twenty or Pipedrive). The choice is saved with the connector's address and key in the keeper-owned settings store, under item 15. The choice is one of the saved values of the CRM row: a save keeps the previous choice beside the previous key and address, and a failed save or an interrupted one (items 6 and 17) puts all three back together. Disconnect (item 18) removes it with them. Changing the CRM or its address is one save, never a Disconnect first, so the previous connection comes back if the new one fails. A successful change of either also clears the field mapping and the won and lost stages (ADR-0038 Decision 6); a failed one leaves them. One function reads that saved choice to say which CRM is connected. Every other connector's form is unchanged, and the rules in items 1 to 19 apply to the CRM row as they do to the rest.

## Amendment, 3 December 2026: removing a vendor key

ADR-0034 adds OpenAI and Mistral keys to the form. They are extra keys of the main AI connector, so
the list of five connectors does not change. This amends items 3 and 18 for those extra keys only:

- The connector page can remove a vendor key once no job uses that vendor. While a job uses it,
  removal is refused and the message names the job to move first (ADR-0034 decision 8).
- Removal is the same journaled transaction as Disconnect (item 18): owner only, logged, and the
  previous value comes back if it fails.
- The main AI key is unchanged. It can only be replaced.

## Amendment 2026-12-07 — Twenty is the first CRM on the form

The CRM row is built (Twenty only; the choice list is where the next CRM is added).

- **Neutral names.** The agents and the People sync read `CRM_KIND`, `CRM_BASE_URL` and `CRM_KEY_FILE` (and `CRM_KEY` in the sync service), never a CRM's own names. The key file on the server is `crm-key`. An older `keeper.json` that still uses `TWENTY_BASE_URL` or `TWENTY_KEY_FILE` loads as the neutral names, with one log line each; the file on the server is not edited and the key file path it names is kept.
- **The choice.** `CRM_KIND` is the saved choice. Before the first console save, an installation's own address stands for the first choice. Unset or unknown means no CRM is connected.
- **Check.** Twenty: `GET /rest/people?limit=1` with the key as a bearer token (a one-row read of a standard object; the row is never kept). A wrong key is refused, a web page is "unexpected". Its live probe is `services/keeper/tests/live/twenty.live.mts`.
- **Consumers.** Agents holding the `crm` capability get the key file mounted when the CRM is saved from the console (an agent without the capability gets nothing, and loses a key its own installation file had given it), and the managed People sync reads the saved CRM too. Every save, also of the key alone, changes what the sync was accepted for, so the sync stops and needs a fresh preview and acceptance before it runs again. A sync with no People database does not read the CRM and is left alone.
- **Egress.** The CRM's host is open only while that CRM is connected, for the agents that hold the capability. A private address uses the single address and port entry.
