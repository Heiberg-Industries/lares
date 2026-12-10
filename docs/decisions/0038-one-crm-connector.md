# ADR 0038 — One CRM connector: contacts as a typed core concept, Twenty and Pipedrive by key

**Date:** 2026-12-02
**Status:** Accepted
**Amends:** ADR-0019 rule 5 (adds contacts to the typed core concepts) ADR-0024 (the MCP track-home lines, see Decision 7, and how a CRM deal is closed, Decision 5) and ADR-0035 (the `Crm` contract gains a close operation, Decision 5). Reconciles with ADR-0024 (Tracks replaced `crm` as the core concept)
**Builds on:** ADR-0035 (the contract package and the Twenty adapter)
**Depends on:** ADR-0033 (the shared console form for connector keys and addresses), which lands separately

## In plain language

Lares needs one way to connect a CRM. The owner picks a CRM in the console, pastes its key on the shared connector form, checks it, and saves. Every CRM feature then works the same way whichever CRM is connected. With no CRM connected, agents and the console say plainly that no CRM is connected.

Contacts (people and companies the owner deals with) become a typed core concept next to mailboxes, calendars, accounting and Tracks. Pipelines are part of Tracks. The CRM is the connector that supplies both.

Twenty comes first, then Pipedrive. Both connect with a pasted key. CRMs that need a sign-in page wait for a later record.

## Context

Before this record, Twenty was wired directly into many places: its own tool set, routing, person lookup, the Notion People sync, approvals and the keeper's environment. A second CRM would mean copying all of that. ADR-0019 requires typed adapters for core concepts and named, gated writes. ADR-0024 made Tracks the core workflow concept and said a CRM is optional. It did not define a neutral contract for contacts, and the CRM is still the only place the owner's commercial contacts live.

## Decision

1. **Contacts are a typed core concept.** ADR-0019 rule 5 now lists mailbox, calendar, accounting, Tracks and contacts. Tracks remains the concept for owner-defined workflows (ADR-0024). "CRM" in this record names the connector, which implements the Tracks contract and the contacts contract. It is not a second core concept. A CRM's manifest declares both contracts: the manifest's `concept` field takes a list (ADR-0019, manifest table).

2. **One CRM per installation.** Each installation connects at most one CRM. Each vendor has one adapter behind one neutral contract. Features that only some CRMs have are extras. An extra is offered only where the connected CRM supports it, and a feature without its extra is switched off with a plain line on the CRM page. Writes for what the CRM owns (a note on a CRM person, deals, outreach state and do-not-contact) go to the CRM, as today. `ContactsHome` is the contract a CRM adapter offers. It is not the home of all people.

3. **Connection by pasted key.** Twenty and Pipedrive connect through the shared connector form (ADR-0033): the adapter declares its address and key fields, and the form runs one harmless read as its Check before saving. The CRM row on that form has a "which CRM" choice. The owner's choice is saved with the adapter's id (for example Twenty or Pipedrive) next to its address and key, in the keeper-owned settings store, so the connected CRM is built from the same adapter after a restart. One function says which CRM is connected, and it reads that saved choice. ADR-0033 is amended to add the choice to the CRM row: the choice is saved, kept and put back together with the key and address. A CRM that needs a sign-in page is not offered until a later record covers sign-in for connectors.

4. **Field mapping on the CRM page.** The owner maps three things to the CRM's real fields, each chosen from a drop-down of those fields: the organisation number, the do-not-contact flag, and the outreach state. An empty mapping switches its feature off. Pipelines and stages are read live from the CRM every time and are never mapped by the owner, with one exception: the won and lost choice in Decision 5.

5. **Closing a deal is defined by each adapter.** The `Crm` contract gains one neutral operation: close a deal as won or lost. Callers say only which deal and which of the two. Each adapter says how that is done in its CRM, and the console says so in plain words. It is a named, gated write like every other.
   - **Twenty closes by stage.** The adapter moves the deal to its pipeline's mapped won or lost stage. When a CRM is connected, the Crm contract gains a raw pipeline and stage discovery operation, so the console can list the live stages of each pipeline. For each Twenty pipeline the owner picks which stage means won and which means lost. Each Track's closing steps use its own pipeline's pair. The choices are saved and checked live against the CRM on every Check. If a picked stage no longer exists, closing a deal is refused with a message that names the stage to pick again.
   - **Pipedrive closes by status.** In Pipedrive, won and lost are the deal's `status` values. Its stages are ordinary pipeline buckets, not closing steps, so there is no pair to pick and no stage to map. The close operation sets the deal's status to won or lost.
   - **A pipeline whose closing is not set up yet still shows as a track, but none of its deals are listed, routed or proposed** until the owner picks its won and lost pair. Without the pair, a deal already won or lost would look open, so ADR-0024's rule that listing returns open items only cannot hold. Closing a deal in that pipeline is refused, with a message that says the owner must choose the pair. Other pipelines are not affected and keep listing as normal.
   - **A CRM track may therefore have no closing steps:** every Pipedrive track, and a Twenty track whose pair is not picked yet. No stage is invented to fill the gap. This amends ADR-0024 rule 1 for CRM homes only.
   - Every other stage is used as the CRM names it, never mapped. Lares may propose closing a deal in any CRM. Every close is a gated write and waits for an approval card.

6. **Switching CRM.** Switching, to another CRM or to another address of the same one, is one save on the connector form, not a disconnect followed by a connect. The new choice, address and key are one journaled replacement (ADR-0033): the old connection stays until the new one has passed its Check and restarted, and comes back if it does not.
   - **Field choices start empty.** The field mapping (Decision 4) and the won and lost stages (Decision 5) belong to one connection. A switch that succeeds clears them and the owner picks again. A switch that fails leaves them as they were.
   - **Record ids from the old CRM become stale** once the switch has succeeded: proposals that point at them are marked stale and refused.
   - **A match** is an exact email address that one record in the new CRM claims alone, or a link the owner has confirmed (ADR-0039 Decision 5).
   - **Facts follow the person** (ADR-0039 Decision 2(b)). Standing facts about a matched person move with them. Only facts with no match are marked stale and refused.
   - **Notion People pages** created from the old CRM are kept and marked as coming from the previous CRM. A matched contact takes over the page: the page's source and record id become the new CRM's, so no one is listed twice. Pages with no match stay frozen as coming from the previous CRM and are no longer updated.
   - **Two or more records with the same email address** are not a match. The page stays frozen and the owner is asked to confirm which one it is.

7. **Outside tools for look-ups only.** A CRM's own MCP server may be added under Outside tools (ADR-0019) for extra look-ups. Core reads and writes never go through an MCP server. This replaces the per-connection MCP mapping as a Track home with approval-gated writes that ADR-0024 allowed; ADR-0024 says so in its own amendment.

8. **People across sources are out of scope here.** How Lares knows who someone is across mail, calendars, contacts, messages and imports is a separate design, settled in its own record. This record does not decide it, and it does not change the ownership rules for people in ADR-0017.

## Consequences

- Callers ask "the connected CRM" rather than naming a vendor. Vendor field names and vendor literals stay inside that vendor's adapter.
- Gating follows the connected CRM's identity, not a vendor name, so approval rules apply to every CRM the same way.
- Adding Pipedrive needs only a new adapter and its declaration. No caller changes.
- The rename of the CRM capability and its tools, and the one-time data change that comes with it, are delivered in later work and each ships with its own release note under ADR-0021.
- Pipedrive tokens belong to one Pipedrive user, so writes show as that user. The connect form says so.
- Live probes are required for each adapter (ADR-0019 quality tiers) before its branch on a third-party response ships.
