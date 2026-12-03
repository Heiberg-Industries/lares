# ADR 0039 — People across sources: live lookup plus confirmed links, no people store

**Date:** 2026-12-02
**Status:** Accepted (the record only; the follow-up changes below are not built yet)
**Amends / reconciles:** ADR-0019 (rule 5: adds "context source" as an integration kind), ADR-0017 (the ownership row for people), ADR-0018 (§7, where a learned fact about an outside person is kept). Does not reopen ADR-0035; the CRM is one context source among several, and what it owns stays written there.

## In plain language

1. An owner's contacts live in many places. The CRM holds customers and deals. The mailbox and calendar hold history. Address books hold phone numbers and addresses. Messages and imports hold more. A partner, a supplier or a friend is often in no CRM at all.
2. Lares does not build a master contacts database. It does not copy everyone into its own tables and it does not sync two ways. Each source stays the truth for its own role.
3. When the agent needs to know who someone is, it asks every source at that moment and merges the answers when it reads them.
4. Lares keeps two small things only: **links** saying that two identities are the same person, and **facts** Lares itself learned about a person.
5. A link is made on its own only when an email address or phone number matches exactly. Otherwise it is made only when the owner confirms. It is never made from a name. The owner can undo a link.
6. A person found only in the mailbox is a real person. An installation with no CRM still knows who people are.
7. A change is written to the source that owns that kind of information.
8. Erasing an outside person removes the links and Lares's own facts, and says which sources still hold the person, because Lares cannot delete from them.

## Context

**The records describe a store that does not exist.** ADR-0017 lists "People, relationships" with the home "Postgres tables (existing identity/network stores)". No such tables exist. The only people tables are for the installation's own members: `user_aliases` holds the spellings of a member, and `resolvePerson` in the box refuses anyone who is not a member. Erasure of a person covers members only. A draft record for the CRM built on that row and proposed that the owner pick one master for contacts, the CRM or Lares's own people tables. There is no second choice to pick.

**The agent finds only people who are in the CRM.** The agent's one tool for "who is this" (`person_lookup`) reads each source in one call and reports each source's state. That part is right. But it decides who someone is from CRM results alone, and its list of sources is fixed. A supplier who is only in the mailbox, or any person on an installation with no CRM, comes back as unknown, and mail, meetings and transcripts are then not read for them. When the owner says that two addresses belong to one person, that is used for one lookup and forgotten.

**The owner ruled on 2 Dec 2026:** live lookup across sources plus a small list of confirmed links.

## Decision

1. **Each source stays the truth for its own role.** The CRM for deals and customer state. Address books for contact details. Mail and calendar for history. Notes and transcripts for what was said. Lares does not hold a master contacts database, a copy of every contact, or a two-way sync. If something seems to need one, it is an open question (see below), not a table.
2. **Lares keeps two things about people, both in tables:**
   - **(a) Confirmed links** between identities that are the same person. An identity is a source record, or just an address, phone number or chat handle seen in a source. A link may join identities in different sources or in the same one, such as two addresses of one supplier who is only in the mailbox.
   - **(b) What Lares itself learned** about a person, as facts. These are rows with the full set of columns in ADR-0017 §2 (`valid_from`, `valid_to`, `recorded_at`, `source`, `superseded_by`, `origin`), in the same shape as the existing standing facts. ADR-0017 §2 still holds for these facts. Today a standing fact belongs only to a member (`user_id`); it has no way to say which outside person it is about. A fact about an outside person therefore needs a **subject reference**, so that lookup can find the fact and erasure can find the rows to delete. The reference must work for a person who is in only one source and has no link, such as a supplier who is only in the mailbox. So it names an identity, in the same sense as in (a): a source record (the source and that source's own identifier for the person), or just an address, phone number or chat handle when no source has a record. It does not name a link. When the owner or an exact match later links that identity to others, the facts follow the person. The exact form of the reference, and the schema change it needs, are defined in follow-up work (items 1 and 4 below), not here.
3. **A context source is an integration kind.** It amends ADR-0019 rule 5, which names mailbox, calendar, accounting and Tracks as typed core concepts. A context source says three things:
   - **What it can tell:** who someone is, what was exchanged with them, facts about them.
   - **What it can be asked by:** email address, phone number, chat handle, name, organisation. A source declares which of these it accepts.
   - **What it answers with:** one of the four states `found | empty | failed | not-applicable`, each with when the answer was fresh. The four states are the shape the lookup uses today, kept for every source. The freshness time is new: today's result has no such field, so adding it is a contract change in follow-up work (item 2 below), with tests. A failed source never reads as "no such person".
4. **Built-in sources are typed:** mail, calendar, CRM, notes and transcripts. Anything else comes in through MCP, under the same rule as every owner-added tool (ADR-0019 rule 10, on tools that have not been reviewed): outside the engine, sandboxed, and never running as engine code. There is no plug-in folder.
5. **How links are made.**
   - Automatically, only on an exact email address or an exact phone number that one candidate claims alone. If two or more records claim the same address or number, or an address moves from one person to another, nothing is linked automatically: the owner is asked, and until then they stay separate.
   - Otherwise, only when the owner confirms, for example "these two addresses are the same person", even when both are in one mailbox, or "that chat handle is her".
   - Never from a name. Two different people with the same name stay two people.
   - A saved link can be undone by the owner. Undoing it removes the link and nothing else.
6. **Identity does not depend on the CRM.** A person found only in mail, contacts or another source is a real person to the lookup. An installation with no CRM still resolves people. Each field in an answer says which source supports it.
7. **Writes go to the source that owns that kind of information.** Deals, outreach state, do-not-contact and notes on a CRM person go to the CRM (ADR-0035). Facts the agent learned about someone, where no source owns that kind of fact, go to Lares's own facts. Address-book sources are read-only unless a later record says otherwise.
8. **Member privacy.** A member's private sources, such as their own mailbox or their phone's contacts, are read only for that member's agent. A link never turns one member's private record into shared knowledge: if a link joins a shared record to a private one, another member's agent sees the shared record and does not see the private one or that it exists.
9. **Other people's words are read for the task, not learned.** Messages from outside people are read for one task inside the flagged outside-text blocks and are never learned from (ADR-0018 §4, which never promotes a third-party observation to a fact).
10. **Erasing an outside person** walks every Lares-owned store that holds them, as ADR-0017 §8 and ADR-0020 §7 already require: the links, Lares's own facts, the conversation record, imported archives, Vault pages and notes, and sync state. It is not limited to links and facts. The routine then reports which outside sources still hold the person, because Lares cannot delete from those. Today erasure covers members only (`erase-person`); extending it is follow-up work.

## Amendment to ADR-0018 §7

ADR-0018 §7 sends a learned fact about a person to that person's page in the Vault. For an outside person, the dated fact is a row in Lares's own facts (decision 2(b), ADR-0017 §2), and that row is the one writable home. A Vault page about that person may show the facts, but it is a view of the rows and is not written to as a second home. Facts about the agent's own behaviour stay where §7 puts them. The note is added on §7 in ADR-0018 itself.

## Amendment to ADR-0017

The ownership row "People, relationships | Postgres tables (existing identity/network stores)" is corrected: people are not a Lares store. Lares keeps links and its own facts. The line "Dated facts, people, relationships … → database tables are the truth" in §2 stays for Lares's own facts and must not be read as a copy of every contact. The note is added on the row in ADR-0017 itself.

## Follow-up work, in order

Each is its own change. None is part of this record.

1. **The link table**, and saving the owner's "same person" answer, which today is forgotten after one lookup. It also defines the subject reference that ties a fact about an outside person to that person, including a person who is in only one source and has no link.
2. **Lookup resolves identity from every source**, not just the CRM. It also adds the freshness time to each source's result, and tests it.
3. **Sources registered from the agent's definition** (ADR-0015), with the Mac contacts and messages helper as the first MCP source.
4. **Erasing an outside person** from every Lares-owned store, with the report of which outside sources still hold them. It uses the subject reference to find the person's facts and links, and it is tested against each store that can carry them (conversation record, archive, Vault, sync state).

Cases these changes must test: a person linked across two sources; two different people with the same name; a chat handle not linked to anyone; a person only in the CRM; a missing or stale import; a member denied another member's private sources; two records claiming the same address, which stay unlinked until the owner confirms; erasing an outside person who also appears in the conversation record and the archive. Later, an organisation can be matched to a project from meetings, notes and colleagues at the same domain; that builds on this and is not decided here.

## Consequences

- No new people store, no sync job and no "master" choice for the owner to make.
- The lookup keeps its four states. What changes is that identity is no longer taken from the CRM alone, and each result gains a freshness time.
- A source can be added without changing the engine's fixed list, as long as it is typed or comes through MCP.
- A link can be wrong. That is why only exact matches are automatic, and why the owner can undo any link.
- Lares cannot remove a person from the sources it reads, so erasure is partly a report, not a deletion.

## Open questions

- Whether a link is kept per member or per installation when one side is private to a member. Decision 8 says it must not leak; where the row lives is for the link-table change to settle.
- How long an automatic link stays when one of its two records disappears from a source.

## Cross-references

- ADR-0017 — the ownership row is corrected; §2 holds for Lares's own facts.
- ADR-0019 — "context source" added as an integration kind.
- ADR-0018 — outside text is read for one task and never learned from (§4 and its operational rules); §7 is amended for facts about outside people.
- ADR-0035 — the CRM is one context source and keeps what it owns.
