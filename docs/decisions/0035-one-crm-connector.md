# ADR 0035 — One CRM connector: a contract in its own package, one adapter per CRM

**Date:** 2026-12-02
**Status:** Accepted (first step built: the contract package and the Twenty adapter). Note, 8 December 2026: the renaming to `crm` and the behaviour with no CRM connected are built too, so point 6 below describes the first step only
**Amends / reconciles:** ADR-0019 (integrations: typed core concepts), ADR-0024 (Tracks). Tracks replaced `crm` as a core concept; "CRM" here means the connector that supplies the pipelines and the contacts.

## In plain language

1. Whatever CRM an owner uses, every feature that needs it asks "the connected CRM" through one contract. Nothing outside a CRM's own adapter knows that CRM's addresses or field names.
2. The contract has two parts. **Pipelines** (Tracks, ADR-0024) now also answer "which deals does this person have, across all pipelines". **Contacts** is new: find a person or company, read a person and their company, list everyone, log a note on a person.
3. Things only some CRMs have, such as an outreach state, a do-not-contact flag, a relationship-warmth score or the CRM's own synced mail, are declared as extras. Without one, that feature is off and the agent says so.
4. The Notion People sync gets a separate read-only entry that can only list people. It cannot write to a CRM.
5. Every change to a CRM goes through one neutral write helper. The write-shape check treats a call to it as a write.
6. Nothing visible changes in this step. Tool names, the `twenty` capability, the `twenty` home and the `TWENTY_*` settings are unchanged; renaming them is the next step.

## Rules every adapter keeps

- Stage ids are scoped to their pipeline.
- `createTrack` and `setSteps` refuse on a CRM home; the CRM owns its pipelines.
- Errors are the four kinds of ADR-0019 (down, not authorised, rate limited) plus not found. Text carries no key and no full address. A rate-limit answer is retried a little, then surfaces as rate limited so a scan can defer.
- Where a CRM's own MCP server exists it may add extra look-ups under Outside tools; it never replaces the contract for writes.

## Where it lives

`packages/crm`: contract types, one folder per adapter, the connected-CRM function, the neutral write helper, and the read-only entry. It is imported by the chief of staff and by notion-sync, and its package is copied into those images.

## Amendment, 3 December 2026: closing a deal

ADR-0038 adds one operation to the `Crm` contract: close a deal as won or lost. Twenty does it by
moving the deal to its pipeline's mapped won or lost stage. Pipedrive does it by setting the deal's
status. Like every change to a CRM, it goes through the neutral write helper.

## Amendment, 7 December 2026: neutral settings

The CRM's settings are `CRM_KIND`, `CRM_BASE_URL` and `CRM_KEY_FILE`; the `TWENTY_*` address and key names of the first step are gone (an older installation file that still uses them is read as the neutral names). ADR-0033 records how the console sets them.
