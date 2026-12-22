# Decision records

Architecture decision records for the Lares engine. One file per decision, numbered and never renumbered. Each record contains Context, Decision (numbered rules) and Consequences. Cite a rule as “Lares ADR-0021 §3”.

## Historical numbering

The engine inherited records 0010, 0013, 0014, 0015 and 0016 when it became a separate project. Gaps belong to decisions outside the engine and are not missing files. From 0017 onward numbering is local to Lares. This repository's records are authoritative for engine behaviour.

## References to records outside this repository

ADR-0009 is not part of this repository. ADR-0016 supersedes its runtime choice while retaining its governance principles (the trust ratchet, one governance module above the model layer). No code cites ADR-0009 as a rule; the only mention in the source tree is a comment in `services/box/lib/member-scope.ts` noting that no such record exists. ADR-0007 is cited in comments in `packages/junk/src/index.ts`, `packages/junk/tests/junk.test.ts` and `services/notion-sync/lib/adapters/twenty-people.ts`; it is not part of this repository either. ADR-0011 is named in ADR-0016 as context only. Never renumber a record; a comment that cites a record missing here should name the behaviour it relies on instead.

## Decision index

| Record | Decision |
| --- | --- |
| [ADR-0010](0010-knowledge-store-authority.md) | One owner per fact; amended by ADR-0017 and ADR-0024 |
| [ADR-0013](0013-agents-name-purposes-gateway-maps-models.md) | Agents name purposes; gateway maps them to models |
| [ADR-0014](0014-proactivity-contract.md) | Proactivity contract |
| [ADR-0015](0015-agents-are-definitions-resolved-at-runtime.md) | Agents are definitions resolved at runtime; reconciled by ADR-0032 on which agents to make; amended by ADR-0027 for when a model change takes effect, and by its own 2026-11-15 note for when instructions and language take effect |
| [ADR-0016](0016-fleet-runs-on-eve.md) | The fleet runs on eve; amended by ADR-0025 |
| [ADR-0017](0017-the-vault.md) | The Vault and its writable-home rules; amended by ADR-0024 for track items and by ADR-0039 for people |
| [ADR-0018](0018-learning-and-dreaming.md) | Learning and dreaming; amended by ADR-0039 for facts about outside people |
| [ADR-0019](0019-integrations.md) | Typed integrations; amended by ADR-0024 to define Tracks as a core concept and by ADR-0039 to add context sources |
| [ADR-0020](0020-conversations.md) | Conversations |
| [ADR-0021](0021-releases-and-upgrades.md) | Releases and upgrades; amended by ADR-0025 |
| [ADR-0022](0022-the-tested-install-path.md) | The tested install path |
| [ADR-0023](0023-member-authority-and-audiences.md) | Member authority and conversation audiences |
| [ADR-0024](0024-tracks.md) | Owner-defined Tracks, their homes, and purpose-first routing |
| [ADR-0025](0025-one-door-layer.md) | One door-neutral layer; a door is an adapter |
| [ADR-0026](0026-who-pays-for-a-door-turn.md) | Who pays for a Slack or Telegram turn; a managed runtime never reads a key file |
| [ADR-0027](0027-changing-a-started-agent.md) | Changing a started agent: the key follows agent, incarnation and model name; what is live at Save; a save ends open conversations, except an edit that only changes how the agent talks (ADR-0036) |
| [ADR-0028](0028-voices-brands-taught-skills.md) | Proposed: one writing profile per person, brands made in the console whose voice wins for brand work, and skills a person can teach as approved Vault notes that add instructions only |
| [ADR-0031](0031-status-of-background-work.md) | Accepted: a scheduled job records its last outcome (running, finished, failed, skipped with a reason) next to its heartbeat; the console shows it with one status part and keeps a page up to date with one hook |
| [ADR-0030](0030-three-console-levels.md) | Accepted: the console has three levels (owner, admin, member), set per person by the owner and decided by one function; the default for anything not placed is owner |
| [ADR-0029](0029-danger-zone-for-changing-tools.md) | Accepted: an outside tool that changes something may run without asking only through a per-tool danger zone the owner confirms by typing the tool's name; audit-logged, badged, and switched off when its description changes |
| [ADR-0032](0032-one-chief-of-staff-with-helpers.md) | Accepted: one chief of staff with skills and bounded helpers is the default; a named agent is for a separate audience, permissions or identity; the framework's own sub-agents stay off; amends ADR-0015 without superseding it |
| [ADR-0033](0033-connector-settings.md) | Accepted: one console form sets a connector's key and address; Check before save; the owner only; the previous values come back if a change fails; amends ADR-0019 and ADR-0032 without superseding them; amended by ADR-0034 so an extra vendor key can be removed |
| [ADR-0034](0034-models-per-job.md) | Accepted: the owner chooses the model per job from the console across Anthropic, OpenAI and Mistral; any model from a vendor with a key, recommended ones marked; owner-entered prices; every job is counted; apply restarts the gateway and then replaces the spending keys (ADR-0040), with put-back only before the first key is switched off; amends ADR-0040 (a confirmed price change may replace the keys), ADR-0033 (only an extra vendor key, OpenAI or Mistral, can be removed once no job uses its vendor; the main AI key can only be replaced; amended 10 December 2026), and ADR-0013 |
| [ADR-0035](0035-one-crm-connector.md) | Accepted: one CRM connector as a contract in its own package, one adapter per CRM; pipelines and contacts behind it; amends ADR-0019 and ADR-0024; amended by ADR-0038 with a close-deal operation |
| [ADR-0038](0038-one-crm-connector.md) | Accepted: contacts as a typed core concept; one CRM per installation, connected by pasted key; closing is defined by each adapter (Twenty by a stage the owner picks per pipeline, Pipedrive by deal status); one neutral operation closes a deal as won or lost; amends ADR-0019 rule 5, ADR-0024 and ADR-0035. Build pending (8 December 2026) |
| [ADR-0036](0036-web-chats-survive-talk-edits.md) | Accepted: an edit that only changes how the agent talks keeps open web chats and their waiting approvals; any other save still ends them (amends ADR-0027 rule 6 and ADR-0015's 2026-11-15 amendment) |
| [ADR-0037](0037-outside-tools-in-channels.md) | Accepted: outside tools have three levels (Public lookup, Private lookup, Changes something); a server's read-only hint only suggests a level and the owner confirms it once on the connect screen; rooms are door data with one switch ("Others may ask"); Private lookups never run in a room; one placement rule in Keeper; others may ask in a room and the owner pays; amends ADR-0019, ADR-0025 and ADR-0026 |
| [ADR-0039](0039-people-across-sources.md) | Accepted: people are looked up live across sources, and Lares keeps only confirmed links and its own facts; no master contacts database, no copy, no two-way sync; "context source" added as an integration kind; amends ADR-0017, ADR-0018 (§7) and ADR-0019 |
| [ADR-0040](0040-replacing-spending-keys-after-a-model-change.md) | Accepted: changing a job's model replaces every spending key (switched off, the budget team moved to the new model set, made again); limits and unchanged jobs' prices are checked to stay exactly as they were; amended by ADR-0034 for a price change the owner confirms |
| [ADR-0041](0041-one-refusal-list.md) | Accepted: one list of refusals, each with a stable code and one plain sentence, so the log, the person and the owner are told why |
| [ADR-0042](0042-owner-prices-and-uncounted-jobs.md) | Accepted: owner-entered prices for any model, kept in the installation's budget state and never in the engine's table; an explicit "Not counted" choice per job skips the spending check, with a required warning and never as a default (both built); amends ADR-0034 decision 5 |
| [ADR-0043](0043-the-host-helper.md) | Accepted: a socket-activated root helper does two fixed things on the keeper's request, swap the main AI key and change a job's model, with the same code as the terminal commands, a check first and put-back on failure; on by default since 2026-12-22; amends nothing |
| [ADR-0044](0044-report-a-problem.md) | Accepted: one shared module decides what a problem report may hold (an allowlist of diagnostics) and builds a pre-filled link to the public bug form; the person sends it, the installation never does; amends nothing |
