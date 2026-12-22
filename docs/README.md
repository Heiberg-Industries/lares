# Lares docs

The engine's decision records, how-tos and runbooks. The decision records say why the engine is built the way it is; follow them and the runbooks for implementation. Internal planning lives in the project tracker, not in this repository.

To install Lares on a server, follow [`install.md`](install.md), or hand [`install-with-an-agent.md`](install-with-an-agent.md) to a coding agent.

Start with `decisions/0015-…` (agents are definitions), `decisions/0017-the-vault.md` (memory) and `decisions/0022-the-tested-install-path.md` (how Lares is installed).

## decisions

- [`0010-knowledge-store-authority.md`](decisions/0010-knowledge-store-authority.md) — One owner per fact: the vault, the atlas, Notion, repositories, the CRM, and a separate taste layer
- [`0013-agents-name-purposes-gateway-maps-models.md`](decisions/0013-agents-name-purposes-gateway-maps-models.md) — Agents name purposes, the gateway maps them to models
- [`0014-proactivity-contract.md`](decisions/0014-proactivity-contract.md) — Every proactive message passes one gate, on the owner's clock, and the gate keeps the receipts
- [`0015-agents-are-definitions-resolved-at-runtime.md`](decisions/0015-agents-are-definitions-resolved-at-runtime.md) — Agents are definitions resolved at runtime; no image, Dockerfile or build per agent
- [`0016-fleet-runs-on-eve.md`](decisions/0016-fleet-runs-on-eve.md) — The fleet runs on eve, self-hosted, and carries three standing costs knowingly
- [`0017-the-vault.md`](decisions/0017-the-vault.md) — The Vault: one name, one writable home per piece of knowledge
- [`0018-learning-and-dreaming.md`](decisions/0018-learning-and-dreaming.md) — Agents learn by adding; consolidation proposes, never edits in place; third-party content never becomes memory
- [`0019-integrations.md`](decisions/0019-integrations.md) — Integrations: official SDKs and typed adapters for the core, a manifest that generates the registries, un-reviewed tools only through MCP
- [`0020-conversations.md`](decisions/0020-conversations.md) — One conversation record, kept twelve months by default, erasable per person
- [`0021-releases-and-upgrades.md`](decisions/0021-releases-and-upgrades.md) — Dated monthly releases, a migration for every breaking change from the first public release, and eve bumped monthly
- [`0022-the-tested-install-path.md`](decisions/0022-the-tested-install-path.md) — One tested install path, web chat first, and no promised support
- [`0023-member-authority-and-audiences.md`](decisions/0023-member-authority-and-audiences.md) — Member authority and conversation audiences
- [`0024-tracks.md`](decisions/0024-tracks.md) — Owner-defined Tracks, their homes and routing
- [`0025-one-door-layer.md`](decisions/0025-one-door-layer.md) — One door-neutral layer; a door is an adapter
- [`0026-who-pays-for-a-door-turn.md`](decisions/0026-who-pays-for-a-door-turn.md) — Who pays for a Slack or Telegram turn
- [`0027-changing-a-started-agent.md`](decisions/0027-changing-a-started-agent.md) — Changing a started agent
- [`0028-voices-brands-taught-skills.md`](decisions/0028-voices-brands-taught-skills.md) — Proposed: writing profiles, brands and taught skills
- [`0029-danger-zone-for-changing-tools.md`](decisions/0029-danger-zone-for-changing-tools.md) — A per-tool danger zone for outside tools that change something
- [`0030-three-console-levels.md`](decisions/0030-three-console-levels.md) — Three console levels: owner, admin and member
- [`0031-status-of-background-work.md`](decisions/0031-status-of-background-work.md) — Background work says where it is
- [`0032-one-chief-of-staff-with-helpers.md`](decisions/0032-one-chief-of-staff-with-helpers.md) — One chief of staff with skills and helpers is the default
- [`0033-connector-settings.md`](decisions/0033-connector-settings.md) — One console form for connector keys and addresses
- [`0034-models-per-job.md`](decisions/0034-models-per-job.md) — The owner chooses the model per job: writer, utility and gate, on Anthropic, OpenAI or Mistral
- [`0035-one-crm-connector.md`](decisions/0035-one-crm-connector.md) — One CRM contract, one adapter per CRM
- [`0036-web-chats-survive-talk-edits.md`](decisions/0036-web-chats-survive-talk-edits.md) — Web chats survive an edit to how the agent talks
- [`0037-outside-tools-in-channels.md`](decisions/0037-outside-tools-in-channels.md) — Outside tools at three levels, on every door
- [`0038-one-crm-connector.md`](decisions/0038-one-crm-connector.md) — Contacts as a core concept and closing deals (partly built: Twenty is the only CRM, and there is no close-deal operation yet)
- [`0039-people-across-sources.md`](decisions/0039-people-across-sources.md) — People looked up across sources (not built yet)
- [`0040-replacing-spending-keys-after-a-model-change.md`](decisions/0040-replacing-spending-keys-after-a-model-change.md) — Replacing spending keys after a model change
- [`0041-one-refusal-list.md`](decisions/0041-one-refusal-list.md) — One list of refusals, so the log, the person and the owner are told why
- [`0042-owner-prices-and-uncounted-jobs.md`](decisions/0042-owner-prices-and-uncounted-jobs.md) — Owner-entered model prices, and an explicit "Not counted" choice per job
- [`0043-the-host-helper.md`](decisions/0043-the-host-helper.md) — A small root helper that changes AI keys and a job's model when the keeper asks
- [`0044-report-a-problem.md`](decisions/0044-report-a-problem.md) — "Report this": a pre-filled public bug report that the person sends

Numbering has gaps; see [`decisions/README.md`](decisions/README.md).

## doors

- [`adding-a-door.md`](adding-a-door.md) — What a new door must provide
- [`door-messages.md`](door-messages.md) — How an agent's messages look on every door, kind by kind

## how-to

- [`using-the-console.md`](how-to/using-the-console.md) — A tour of the console's pages
- [`erasing-a-person.md`](how-to/erasing-a-person.md) — Erase one person from an installation
- [`tracing-with-langfuse.md`](how-to/tracing-with-langfuse.md) — Sending traces to hosted Langfuse

## runbooks

- [`definition-backups.md`](runbooks/definition-backups.md) — Optional Git backups of agent definitions
- [`export-and-teardown.md`](runbooks/export-and-teardown.md) — Export, restore and tear down an installation
- [`outside-tool-tokens.md`](runbooks/outside-tool-tokens.md) — Outside tools: access, tokens, levels and removal
- [`vault-import.md`](runbooks/vault-import.md) — Bringing an existing folder of notes into the Vault

## reference

- [`console-design-system.md`](reference/console-design-system.md) — The console's look: its values, grid and shared parts, and the tests that hold pages to them
- [`connected-account-store.md`](reference/connected-account-store.md) — How member-owned connected accounts are stored
- [`member-authority.md`](member-authority.md) — Members, sign-in, console levels and who a conversation acts for
- [`gateway-admission.md`](gateway-admission.md) — How the model gateway asks permission before a call, and settles it
- [`gateway-budget-authority.md`](gateway-budget-authority.md) — The keeper's side of that check, and pricing
- [`budget-financial-journal.md`](budget-financial-journal.md) — The spending journal, its recovery and restore rules
- [`private-metadata-api.md`](private-metadata-api.md) — The contract for the private metadata device API

## releases

Maintainers publish a test release with one command: [`publishing-a-test-release.md`](publishing-a-test-release.md).

Release notes say what changed, what breaks and how to upgrade. The newest published notes are
[`rc.15-notes.md`](releases/rc.15-notes.md). The notes for rc.16, not yet cut, are
[`rc.16-notes.md`](releases/rc.16-notes.md). Earlier ones are
[rc.14](releases/rc.14-notes.md), [rc.12](releases/rc.12-notes.md), [rc.11](releases/rc.11-notes.md), [rc.10](releases/rc.10-notes.md), [rc.9](releases/rc.9-notes.md),
[rc.8](releases/rc.8-notes.md), [rc.7](releases/rc.7-notes.md) and [rc.6](releases/rc.6-notes.md).

## installation

- [`door-ingress.nginx.conf.example`](installation/door-ingress.nginx.conf.example) — Example configuration for an NGINX reverse proxy in front of the door

## contributing

- [`pr-ci.md`](pr-ci.md) — What CI runs on a pull request
- [`release-dependency-check.md`](release-dependency-check.md) — The dependency check before each release candidate
- [`public-docs-corpus.md`](public-docs-corpus.md) — Which pages are packaged for agents to read
- [`solutions/2026-11-24-process-group-exit-depends-on-pid-1.md`](solutions/2026-11-24-process-group-exit-depends-on-pid-1.md) — Lesson: how long a killed process group stays visible depends on PID 1
- [`website-repository.md`](website-repository.md) — Where the public website lives
- [`tools/design-preview/README.md`](../tools/design-preview/README.md) — standalone visual and interaction preview; sample state only
