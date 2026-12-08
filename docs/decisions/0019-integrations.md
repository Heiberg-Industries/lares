# ADR 0019 — Integrations: official SDKs and typed adapters for the core, a manifest that generates the registries, un-reviewed tools only through MCP

**Date:** 2026-09-18
**Status:** Accepted
**Supersedes:** —
**Amends / reconciles:** the adapter ladder (private, contributed, shipped) and the preference for a
typed client over a hosted MCP server for core concepts. Neither is withdrawn; this ADR states how
they fit together (see Context).

## In plain language

1. Lares had grown several separate ways of talking to Notion and Slack, and of signing a person into Google — each copy solving the same small problems (retries, rate
   limits, refreshing a token) slightly differently.
2. This decision says: one official software library per vendor, written once, used everywhere.
3. For the handful of things every installation needs — a mailbox, a calendar, bookkeeping,
   and Tracks — Lares writes its own small, typed connector rather than leaning on a general-purpose
   tool-calling protocol (MCP) that the model has to interpret at run time.
4. A new "manifest" file describes each integration once — what it touches, which countries it
   works in, which outside addresses it calls, which secrets it needs — and a checker writes the
   connections list, the documentation and the console's rows from that one file, so they cannot
   drift apart.
5. Anything the owner adds that has not been reviewed — a spreadsheet tool, an unfamiliar
   vendor's server — stays outside the engine and reaches it only through the reviewed connection
   protocol (MCP), sandboxed, never running as part of the engine's own code.
6. Microsoft 365 is not part of the first public release; it arrives afterwards, built the same
   careful way as everything else.
7. Whether an integration is Lares's own work, a contribution, or a member's private connector is
   now a separate question from how good it is — a private integration can still meet the same
   quality bar, and a shipped one is always held to it.
8. Nothing changes for an owner; this is what the coding agents build from.

## Context

**The duplication was real.** Notion had three independent hand-rolled HTTP clients, one of them
inline in a schedule that runs inside a sealed container whose only egress is a proxy, so it built
its own dispatcher rather than reuse the shared client. Slack was reached through hand-rolled
clients against `https://slack.com/api` rather than the official package. Google sign-in had
several separate OAuth wirings, all already built on the official `googleapis` package (or
`googleapis-common`, deliberately, to keep `googleapis`'s large bundle out of the shared kit); the
SDK choice was already right, but the refresh, retry and error handling around it was written
several times over. Some consumers already do it right: the Atlas Notion source takes the page reader
as an injected dependency rather than building its own client.

**The connections list was hand-maintained and drifted.** `packages/agent-kit/src/connections.ts`
was a hand-written array describing credential custody, secrets and instances per vendor, and
comments elsewhere pointed at `lib/integrations/registry.ts`, a file that no longer exists. Stale comments are exactly
the drift a generated registry removes by construction.

**A region field already exists and is enforced.** `packages/agent-kit/src/persona/capability-docs.ts`
defines `AdapterRegion` (`{countries, reason} | "global"`) and requires it on every
`kind: "adapter"` capability doc, checked by `packages/agent-kit/tests/capability-region.test.ts`.
The manifest below carries the same field forward rather than inventing a new one.

**The never-widen check already exists**, one layer below where ADR-0015 describes it.
`packages/agent-kit/src/manifest.ts` states the rule ("a skill composes capabilities the
agent ALREADY holds... it can never widen access"); the enforcement itself is
`assertSkillsWithinGrants` in `packages/agent-kit/src/skill-grants.ts`, which throws naming
the skill, the capability and both scopes when a skill's declared requirement exceeds its agent's
grant.

**Reconciling two positions.** The adapter ladder sets out private (outside the process, speaking
MCP), contributed (a PR, reviewed against a six-point checklist: live probe, declared region,
egress documented, secrets by declaration, no telemetry, contract tests) and shipped (merged,
maintained by the project), and recommends that a member's *private* integration stay outside the
engine and speak MCP. Separately, for accounting, the public MCP servers for the vendor are all
read-only and cover none of the write half, which is where the entire value is — so there is
nothing to reuse and a typed client is preferred. Read together, these are not in tension: the
adapter ladder is about **provenance** — where an integration's code lives and who maintains it
(private / contributed / shipped) — while "typed client, not MCP" is about **quality and
capability** for the concepts the core needs to reason about precisely (a write needs a typed
capability the ratchet can gate; a read-only MCP wrapper cannot express that). This ADR states
explicitly what was implicit: provenance and quality tier are two separate axes. A private
integration can be MCP and still meet the quality bar for its owner's own use; a *core* concept
(mailbox, calendar, accounting, Tracks) is always a typed adapter, whatever its provenance, because
the ratchet and the approval cards need to know exactly what a write does.

## Decision

1. **Official vendor SDKs first.** `googleapis` (already used), `@notionhq/client`,
   `@slack/web-api`. A hand-rolled HTTP client is only for a vendor with no maintained SDK.
2. **One shared request helper** for vendors with no SDK: timeout, retry with backoff, a
   single-flight refresh lock, pagination, and four error kinds — down, not authorised, rate
   limited, not subscribed.
3. **Shared credential types with a `test` call.** One shape per auth kind (API key, OAuth2),
   checked at save time, not discovered on first real use.
4. **Owner-supplied OAuth client; no vendor in the sign-in path.** The owner pastes their own
   client id/secret into the console; Lares never operates a central account-linking service on
   the owner's behalf.
5. **Typed adapters, never MCP, for the core concepts:** mailbox, calendar, accounting, Tracks,
   contacts. *Amended 2 December 2026 by ADR-0038: contacts added.*
   These are the concepts the ratchet and approval cards reason about; an adapter's write calls
   are named, typed and gated the way `accounting`'s contract already is
   (`accounting.inbox_submit`, `accounting.record_purchase`, etc. — deliberately no
   `send_invoice` or `pay`).
6. **One manifest per integration; a checker generates the registries.** The manifest is the
   single source; `connections.ts`, the capability docs, the console's integration rows and the
   outbound allow-list are all generated from it. CI fails when a generated file is stale (the
   Home Assistant `hassfest` pattern).
7. **Quality tiers, enforced in CI.** The existing six-point checklist from the overlay-inventory
   doc (live probe, declared region, outbound hosts documented, secrets by declaration, no
   telemetry, contract tests) is the entry tier. A `quality.yaml` per integration records
   `done | todo | exempt + comment` per rule; a claimed tier not backed by its rules fails the
   build.
8. **Provenance (core / contributed / private) is recorded separately from quality.** The
   adapter ladder answers "who maintains this and where does it live"; the quality tier answers
   "how good is it". A private integration is never asked to meet a bar it cannot reach through
   MCP; a contributed or shipped integration is always asked to meet the entry tier before it
   merges.
9. **A Repairs inbox**, generalising the existing backup-alarm pattern: what broke, how
   bad, from which release it stops working, how to fix it — fed by sign-in failures, rate
   limits, a stale generated file, or a failed live-probe re-run.
10. **No third-party code runs inside the engine.** Un-reviewed tools reach an agent only through
    MCP, outside the engine process: a tool allow-list per connection; every call stays behind approval
    unless the owner switched that one tool to "run without asking". Only a tool marked as a lookup can be switched on (a tool
    that changes something always asks); the switch is the owner's recorded decision (who, when) and is bound to the
    description the owner saw, so a changed description ends it. A lookup under that switch still asks once the turn has read
    someone else's words, and Keeper re-checks the switch, the pin, the ratchet level and the session on every call; tool descriptions are pinned and diffed on
    every change (an official vendor's own MCP server can carry commercial instruction text in its tool descriptions — that text must never reach the core prompt unreviewed); the server's own instruction text is kept out of the core prompt; where the
    server runs is recorded against the connection.
11. **Microsoft 365 comes after the first public release**, on the official Graph SDK for JavaScript, behind the
    same neutral mailbox/calendar contract as Google — not on Microsoft's own hosted "Work IQ"
    MCP servers, and not on Google's own hosted Workspace MCP servers. Both are previews, vendor-hosted, add a hop rather than remove one, and expose
    either ten generic verbs (Microsoft's `do_action <path>` shape) or draft-only tools (Google's
    Gmail MCP has no send) — neither gives the ratchet the typed, named writes it needs, and both
    put an additional vendor gateway between Lares and a mailbox Lares can already reach directly
    with the SDK.

## The manifest

| Field | Purpose |
| --- | --- |
| `name` | folder name = integration id |
| `concept` | the neutral Lares contract(s) it implements, if any — one or more of (`mailbox`, `calendar`, `accounting`, `tracks`, `contacts`), as a list; absent for a vendor-specific integration with no shared contract |
| `capability` | the capability id(s) it backs, matching `packages/agent-kit/src/persona/capability-docs.ts` |
| `region` | ISO 3166-1 alpha-3 countries + reason, or `"global"` — the existing `AdapterRegion` shape, unchanged |
| `data_path` | `self_hosted \| eu_cloud \| non_eu_cloud \| owner_chosen` — where the vendor actually processes data |
| `outbound_hosts` | every host the adapter reaches; generates the proxy/squid allow-list entry |
| `secrets` | named secret files only; the checker fails on any undeclared secret read |
| `credential_type` | which shared credential type it uses, and whether the owner supplies their own OAuth client |
| `quality tier file` | pointer to its `quality.yaml` |
| `codeowner` | who is notified when it breaks |

**Generated files the checker produces:** `packages/agent-kit/src/connections.ts`, the capability
docs' vendor/region fields, the console's Connections rows, and the outbound proxy allow-list.
All four become derived output; none is hand-edited once the manifest exists.

## Consequences

**Positive:**
- One Notion client, one Slack client, one Google sign-in flow — the retry, rate-limit and
  refresh logic each current copy solves separately is solved once.
- A stale registry (like the dangling registry comments that motivated this) becomes structurally impossible: the file the checker generates cannot disagree with the
  manifest that produced it.
- Provenance and quality no longer get confused with each other, which the adapter ladder already needed but did not say plainly.

**Negative / accepted trade-offs:**
- Collapsing three Notion clients and the Slack clients into one each is a real refactor across
  several services, not a small one; it touches `services/notion-sync`,
  `services/chief-of-staff` and `services/atlas`.
- The manifest and checker are new build-time machinery that must itself be tested before
  anything depends on it (a stale-generated-file bug here would be worse than hand-maintained drift, because it would look authoritative).
- Microsoft 365 stays unavailable in the first public release; an owner who needs it must wait.

## Operational rules

- Do: write one manifest before writing a new integration's code; let the checker generate
  everything else.
- Do: keep provenance and quality tier as two separate fields on every integration, always.
- Don't: let a private, MCP-based integration claim a quality tier meant for a typed core
  adapter.
- Don't: add a vendor-hosted MCP server as a core integration, however convenient, while the
  vendor's own SDK exists.
- Don't: let an MCP server's own instruction text reach the core prompt unreviewed.

## Open questions

- The exact schema and CLI for the manifest scaffold (`pnpm lares:integration new`, a borrowed shape) — a build decision, not this ADR.
- The typed Tracks contract is defined by ADR-0024. Its implementation and contract tests
  belong to the Tracks build slices, not this decision record.

## Cross-references

- ADR-0015 (agents are definitions), ADR-0016 (eve)
- ADR-0024 §§2–5 (Tracks contract, homes and routing)
- Research on Home Assistant/n8n (the manifest-generates-registry pattern) and on the Microsoft/Google hosted MCP servers

## Amendment 2026-10-26 — Tracks replaces CRM as the core workflow concept

ADR-0024 amends rule 5 and resolves the open question about a neutral CRM contract. Tracks is
the typed core concept for owner-defined workflows. A Vault home is available by default; a
typed CRM adapter or owner-supplied MCP mapping is optional. This terminology does not change
ADR-0023's authority, audience or approval requirements.

## Amendment 9 Nov 2026 — an agent works on its owner's chosen mailbox

E-mail triage and reply drafting run on a Google mailbox the agent's owner connected as a
personal account, chosen per agent on its Access tab. Only the agent's current owner chooses,
only from their own accounts, one mailbox per agent. The agent writes drafts and never sends.
The choice stops working on disconnect, on reconnect (the owner confirms again) and when the
agent changes owner; the Access tab says why. This replaces the older e-mail door.

## Addendum: outside custody comes with the install, and the outside route's hosts come from the connections

**Switched on by the installer.** A fresh install, and the first `lares update` of an installation that has none of it, prepares outside custody once: one key only the keeper can read, a custody block bound to that key's fingerprint, and one route consumer with its own address and no hosts. The keeper container is pinned to that address, so the route's source address is the keeper's own. An installation that already has custody is left exactly as it is. A key without a custody block, or the reverse, is a half-finished setup: the installer refuses and names operator recovery, and never adopts it. `lares doctor` says in plain words whether outside tools are on and whether the route is ready.

**How a host enters and leaves the route.** The route's allowed hosts are the hosts written in root configuration (kept as they are) plus the https hosts of outside tools that take effect in the saved definitions of the agents the keeper manages: the agent holds a grant of `outside` that is not `none`, its autonomy for `outside` is not `never`, and the tool's address passes the same check the definition check applies. A host enters when such a definition is saved, and leaves when the tool is removed, the grant is withdrawn, or the agent is retired. Nothing an agent says, reads or receives can add a host, because only a saved definition is read. The proxy rules, the firewall rules and the route's policy hash are rebuilt together on every save, and the hash includes the host list, so a review taken before the list changed no longer matches and is refused. The route stays closed until the new rules are acknowledged, and it is acknowledged again after every keeper start.

## Addendum: a connected lookup reaches the agent in a chat door, for the person who claimed it

**What was wrong.** Outside tools were offered only in a verified private web-chat session. A conversation on a chat door (Slack, Telegram) was offered none, so after a successful connect the agent said the connection was listed but none of its tools reached it. Nothing was logged, because nothing was looked up.

**The decision.** One rule, in one place for every door: in a private chat on a door, the person who claimed that door is offered the outside lookups the owner switched on to run without asking, and nothing else. A tool that would need a card, a tool that changes something, a shared room, a second person and a door nobody claimed are offered nothing. A door has no card the engine can bind to an outside call, so a lookup there that would have needed one (the conversation has already read text from outside) is refused in words, never raised as a card.

**How it is checked.** The agent names the door, the claim it speaks under and the conversation, as it does for a door's private notes, and never a member. Keeper takes the member from its own configuration, rechecks that the applied claim is still this one and its holder is still the active owner, then applies the same trust rules as in web chat: the applied definition, the per-tool switch, the description the owner saw, the ratchet level and the spending authority. Keeper's custody role cannot read the door tables, so the claim is checked in the broker before custody is asked.

**Shaped for later.** Which surface may be offered which tool is one function (`outsideToolOfferedOn`). A shared channel, with a per-tool "allowed here" setting, is a new case there and in Keeper's claim check; it is not built. *Note, 8 December 2026: shared channels were built under ADR-0037, and `outsideToolOfferedOn` no longer exists.*

## Addendum: the installation keeps one directory of outside connectors, and its saved records open the outside route

**What this adds.** One record per outside server (`outside_connectors`, box SQL 039): a technical name that never changes, a display name people see, the https address, how the server wants you to log in (none, a pasted token, or the server's own sign-in page), a short description, the tools the server listed with their descriptions and a hash of the list, and whether setup is finished (`setup`, `connected` or `retired`). It is the installation-level record the connector screens read. It holds no credential, and its `created_by` is a role label (`owner`, `host` or `adopted`), never a person; who did it is in the keeper audit log.

**It is not authority.** What an agent may do stays in that agent's saved definition, exactly as before: the grant, the allowed tools, the trust switches and the never-widen check are untouched. A directory record gives no agent a tool and no tool a permission. Removing a connector from the directory is a separate step from taking it off agents.

**Who writes it.** Only keeper actions the designated owner presses (create, rename, retire, probe, and list, which also adopts), each checked against the signed-in session inside the keeper. The database grant is the application role's alone, as for the other application-written tables; the financial and custody roles have none. Rename changes only the display name, so every declaration and held credential that names the technical name keeps working. Retire sets `state` and `retired_at` and frees the name: the name is unique only among connectors that are not retired.

**Adoption, with no migration.** Connections agents already declare are grouped by name and address and entered as `connected` records the first time the owner lists the directory. Only connections that take effect in a saved definition are grouped (the same rule the route uses), so adopting never adds a host the route did not already have. A name used with two addresses, a name too long for the directory and a non-https address are left where they are and reported. No definition and no credential is touched, and a connector the owner retired is not adopted again.

**A new source of route hosts.** The outside route's allowed hosts are, as before, the root-configuration hosts and the https hosts of outside tools in the saved definitions of the agents the keeper manages. A third source is added: the https hosts of directory records in `setup` or `connected` state. This is what lets the keeper check a server before any agent uses it. The same safeguards hold. A host enters only when a keeper action saved the record: nothing an agent says, reads or receives can add one, and the table accepts https addresses only. A retired record's host leaves on the next rebuild, as does a removed tool's. The proxy rules, the firewall rules and the route's policy hash are rebuilt together after every create, retire and first adoption, and the hash includes the list, so a review taken before the change is refused. The route stays closed until the new rules are acknowledged; if the rebuild fails the record stays saved, the action says the route is not ready, and the check refuses in words until the next rebuild.

**The login check.** The keeper asks the server one question, with no credential of any kind: an MCP `initialize`, sent through the outside route under the same lease discovery uses. A 200 that speaks MCP means no login. A 401 whose challenge points at protected-resource metadata (`resource_metadata`) means the server's own sign-in page. Any other 401 means a token. Any other answer is refused in words, and nothing is guessed. Sign-in is recorded as the connector's kind and is not usable until sign-in custody exists; a sign-in connector cannot be set up as a working one before then.

## Addendum: the descriptions the owner accepts are the pin

When the owner accepts a connection's tool descriptions in the console, Keeper records those exact words as the pin for that agent and connection (the same fingerprints the agent's own first read would record). A lookup the server marks read-only can then be switched on to run without asking in the same connect, without a conversation having read the tool list first. A later change to a description gives a different pin and stops the tool, as before. A save that would give a read-only agent a tool that changes something is reported per tool instead of refused as a whole, and only the installation's designated owner may widen that agent's outside access.

## Addendum 24 Nov 2026: a trusted lookup may chain on the connection it already used

**What was wrong.** A trusted lookup runs without a card only while the turn has read no outside text. The first result taints the turn, so the follow-up lookups on the same connection (a company record, then its shareholders) were refused on a chat door and raised a card on web chat. A door has no card, so a multi-step lookup in one message was impossible.

**The rule.** In one turn, a trusted lookup (switched on by the owner, read-only, description still matching its pin) runs without a card even after the turn has read outside text, provided every piece of outside text the turn has read so far came from trusted lookups of the SAME connection. Anything else keeps the old behaviour: a card on web chat, a refusal in words on a door. That includes mail, a read link, search output, another connection, a tool that is not a trusted lookup (even on the same connection), a taint with no named source, and a turn that cannot be identified. It is one rule for both surfaces.

**Where it lives.** The turn's taint (`origin-taint.ts`) now also remembers whether it has stayed attributable. A trusted lookup is noted before it runs, by the tool's own execute wrapper, which is the one place that knows the pin. The hook that writes the taint when the result arrives names the connection, and the kit accepts that source only for a call noted that way. Any other writer of taint passes no source and makes the turn mixed for good, like the taint itself, it only narrows. The approval policy asks the kit one question. Keeper does not look at taint: it re-checks the trust, the pin and the session on every trusted run and needs no change.

**The remaining risk.** Outside text from that service can now steer further lookups that are read-only and already trusted on the same service, with no card. It can send conversation text to that service as query input. It cannot reach another connection, a tool that changes something, mail, links or memory writes without the old checks. The owner's choice to trust a tool is the bound.

## Addendum 26 Nov 2026: the owner's Token choice stands over a sign-in page

Many servers offer their own sign-in page and also accept a token, usually an API key from the server's maker, sent as a bearer credential. When the owner chooses Token on Add, or presses Use a token instead on a connector recorded as a sign-in server, the keeper records the connector as a token connector, whatever the unauthenticated question got back. From then on it follows the token rules exactly: the token is typed once, sealed in custody, and sent only as the bearer credential. No sign-in material is fetched, stored or used, and sign-in custody is still not built. Without the owner's word, the login check is unchanged for a new connector: a 401 that points at protected-resource metadata is recorded as sign-in and is not usable. A connector already recorded as a token connector stays one when a later check sees a sign-in page, so Check it works cannot undo the owner's choice; a later check can still record that a server needs no login. If the server refuses the token, discovery fails in words as for any token server.

## Amendment 2026-12-02 — contacts join the typed core concepts

ADR-0038 adds contacts to rule 5's list of typed core concepts: mailbox, calendar, accounting, Tracks and contacts. The CRM is the connector that implements the Tracks and contacts contracts; it is not a separate core concept. Connection, field mapping and the one-CRM rule are in ADR-0038.

## Amendment 2 Dec 2026 — three levels replace "run without asking" for lookups

ADR-0037 replaces the "run without asking" switch for lookups with three levels per outside tool: Public lookup, Private lookup and Changes something. Public lookups may answer in shared rooms; Private lookups answer in private chats and web chat, and never in a shared room. Every tool starts as approval-required, also one the server marks read-only: the hint only suggests Private lookup, and the tool skips approval only after the owner confirms it on the connector page. A change to the tool's pin drops the confirmation. A lookup chains without a card only on the same connection, from Public to Public or from Private to a Private lookup that is not open-world. The `trusted` list is retired and replaced by `levels`. The rule that a changing tool always asks, and ADR-0029's danger zone, are unchanged.

*Note, 8 December 2026: the owner confirms levels when giving access (the connect screen); the connector page changes them later (ADR-0037, amended 5 December 2026).*

## Amendment 2 Dec 2026 — a context source is an integration kind

Rule 5 names mailbox, calendar, accounting and Tracks as typed core concepts. A **context source** is added as a kind: something that can tell who a person is, what was exchanged with them, or facts about them, that can be asked by email, phone, chat handle, name or organisation, and that answers with `found | empty | failed | not-applicable` and its freshness. Built-in sources (mail, calendar, CRM, notes, transcripts) are typed; any other source comes in through MCP under the same unreviewed-tools rule, not as engine code. See ADR-0039.
