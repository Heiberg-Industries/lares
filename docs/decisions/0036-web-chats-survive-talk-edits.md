# ADR 0036 — A web chat survives an edit that only changes how the agent talks

**Date:** 2026-12-02
**Status:** Accepted (design ruled by the owner, 2026-12-01)
**Amends:** ADR-0027 rule 6 and its Consequences line "Open web-chat conversations survive no save"; the ADR-0015 amendment of 2026-11-15, sentence "A web-chat conversation is ended by a save"

## In plain language

1. Saving an edit to how an agent **talks** keeps its open web chats going. Those are: its name shown, description, gender, duties, personality, language, schedules, and where its messages go.
2. An approval waiting in an open web chat can still be answered after a talk edit.
3. A chat that survives a talk edit keeps the wording it began with. A new chat uses the edit. The page says so before Save: "Open chats keep going; new chats use this change."
4. Saving an edit to what the agent **may use** still ends its open web chats, as today. So does changing who may use the agent, a member's role, or the agent's model. The page says so before Save: "Saving ends this agent's open web chats."
5. Any part of a definition that is not on the talk list counts as "may use" by default. A part added later is covered without anyone remembering this record.

## Context

ADR-0027 rule 6 ends every open web chat on every save. A conversation holds the agent's access
revision from when it began, and a new definition moves that revision on. A conversation that read
the agent's private notes is also bound to the definition it read them under. Both rules protect
who sees what. Closing every chat on every save is stricter than either protection needs. An owner
who fixes a typo in the duties loses a chat and any approval waiting in it.

Two mechanisms must be designed around, not one:

- the access revision, moved by a trigger on the agent definitions table on every save
  (`services/box/sql/014_agent_access_grants.sql`), which revokes every open web chat of the agent;
- the private-notes guard, which binds a conversation that read notes to the definition it read them
  under.

The owner ruled on 1 December 2026 that only a narrower set of edits keeps chats open. The rest of
this record is that ruling.

## Decision

1. **Two fingerprints, side by side.** The **full fingerprint** is the existing hash of the whole
   definition and stays unchanged for every other guard. The new **access fingerprint** hashes the
   definition with only the talk parts removed (see rule 2). Web-chat conversations and their
   waiting approvals bind to the access fingerprint. So does the private-notes binding: a
   conversation that has already read a Vault note binds to the access fingerprint, not the full
   one, so it survives a talk-only save. This moves a guard that ADR-0017 says must not weaken; the
   owner ruled it on 3 December 2026. The note-area revision checks stay exactly as they are, so any
   widening or change of note areas still ends the conversation. Every other guard is unchanged:
   member, policy, use grants, note-area grants and their revisions, expiry, and agent ready.
   The code change (the captured `session_definition_hash` check in
   `packages/agent-kit/src/console-vault-source-history.ts`, moved to the access fingerprint) is
   follow-up work, not part of this record.
1a. **A revision counter for the access fingerprint.** Each agent keeps a counter that goes up only
   when its access fingerprint changes, never on a talk-only save. A web-chat conversation binds to
   the counter as well as to the fingerprint. So an edit that goes A to B to A moves the counter
   twice, and a chat bound to the first A no longer matches, even though the fingerprint is the same
   again. The counter is not the full fingerprint and is not moved by talk edits.
   *Amended 2026-12-03:* a save that changes only a run-without-asking switch (`trusted` or
   `danger`) moves the access fingerprint but not the full fingerprint. It ends the agent's open web
   chats directly and leaves the counter where it is. A stored outside-tool token is bound to the
   counter as well as the full fingerprint (rule 7), so moving it would cut the agent off from that
   tool until the token was sent again. A chat ended this way stays ended, so switching back (A to
   B to A) does not revive it.
2. **The remove-list.** The access fingerprint is computed with these parts removed, and nothing
   else: the display name; the description; the gender; the language; the duties file name; the
   schedules; the delivery settings; the duties text; and the personality text. Everything else
   stays in the access fingerprint, including the name, model, role, scope, channels, doors,
   framework tools, grants, autonomy, skills, egress, persona, outside tools, and the
   run-without-asking switches (`trusted` and `danger`). Turning one of those switches on or off
   is a "may use" edit and ends the agent's open web chats. The list is written as things removed, so **a new part is "may
   use" by default** until someone adds it to the remove-list in a later record.
3. **What keeps a web chat open.** A save that changes only parts on the remove-list keeps open
   web chats and their waiting approvals. A save that changes any part on the access fingerprint
   ends them, as ADR-0027 rule 6 does today.
4. **What still ends a web chat.**
   - an edit to any "may use" part (notes it may read, permissions and their levels, outside tools,
     the run-without-asking switches, skills, personal accounts, doors, role, the model);
   - a change to who may use the agent (the Access page) or a member's role;
   - a model change. Model reaching running conversations is a separate piece of work.
5. **Old wording is accepted.** A surviving chat keeps the duties, personality and language it began
   with, as Slack and Telegram conversations already do (ADR-0015 amendment of 2026-11-15). A new
   chat starts on the saved definition.
6. **The warning follows the server's rule.** The page shows "Saving ends this agent's open web
   chats" only when the save will end chats. It uses the same comparison the server uses. The
   warning is advice; the server's check is the guard.
7. **Waiting approvals survive with their conversation.** Each approval card's policy fingerprint is
   switched to the access fingerprint, so a talk edit does not invalidate it. Receipts and custody of
   outside calls stay on the full fingerprint.
8. **The spending check is unchanged.** Its hash is taken per message, so surviving chats are
   already admitted. This is proved by a test, not assumed.
9. **Apply.** Applying a definition keeps a conversation's identity (set only at provisioning). Only
   "may use" edits need Apply, so Apply ends no new chat.

## Known limits

- Every save marks the agent busy for a few seconds. A message or answer sent in that window is
  refused and can be sent again.
- While a "may use" save waits for Apply, a further save stops an agent that is guarded by spending
  until Apply, as today.

## Attack ruled out

A "may use" edit that widens what the agent can do still ends every open web chat. Every grant,
level, skill, outside tool, run-without-asking switch and door is in the access fingerprint, and an
A to B to A edit is caught by the revision counter, or, for a switch-only edit, by ending the chat
for good (rule 1a). A new field is in by default and old
rows fail closed. The warning on the page is never the guard.

## Consequences

**Gained:**

- An owner's edit to how an agent talks no longer ends a conversation or an approval waiting in it.

**Given up:**

- A talk edit does not reach an open web chat until a new chat starts. The chat keeps the wording it
  began with.
- Some code paths must learn the new fingerprint. Until they do, a guard that still reads the full
  fingerprint keeps the stricter behaviour, so the change fails toward closing chats, not open.

**Proof required before the change ships** (in the build ticket, not this record): a talk edit keeps
the next message, a waiting note write, a waiting outside card, a note read and a model call working;
a "may use" edit ends the chat for each kept part, and a note-area widening ends it too; an edit that
goes A to B to A ends the chat (rule 1a); a switch edit ends the chat; rows and captures from before the upgrade fail closed; a table test
covers every field in the definition schema; and the migration runs on an empty database in the image
probe.

## Cross-references

- ADR-0015 — agents are definitions; its 2026-11-15 amendment is amended here (its sentence "A
  web-chat conversation is ended by a save" no longer holds for talk edits).
- ADR-0027 — changing a started agent; rule 6 and its Consequences line are amended here.
- ADR-0017 — the vault and the private-notes protection this record must not weaken.
- ADR-0020 — conversations, logs and retention.
