# ADR 0037 — Outside tools in channels and on every door, at three levels

**Date:** 2026-12-02
**Status:** Accepted 2026-12-02; revised 2026-12-03 after the owner's ruling on the review threads (starting levels; no Private lookups in rooms; a read-only hint needs the owner's confirmation; chaining on the same connection only); revised 3 December 2026 again: Private lookup results chain on the same connection too, but only to another Private lookup that is not open-world; build pending (see the note of 8 December 2026 below); amended 5 December 2026: the owner confirms levels once, on the connect screen
**Supersedes:** —
**Amends / reconciles:** ADR-0019 (a lookup's "run without asking" switch is replaced by three levels), ADR-0025 (a shared room may start a turn; room and sender identity travel with the door's verified identity), ADR-0026 (the owner pays for a turn another person starts in a shared room). ADR-0029 (the danger zone) is unchanged.

*Note, 8 December 2026: the levels, rooms, others asking in a Slack room and the console controls are built. Not built: cards for Changes something in a private door chat (section 6), Telegram rooms and room display names.*

## In plain language

1. An outside tool is a tool from a connected server, such as a company registry, a mailbox or a notes app. Today such tools work only in the web chat and in private Slack or Telegram chats. A shared Slack channel never gets them.
2. Every outside tool gets one of three levels, set by the owner:
   - **Public lookup**: finds information that anyone may see, such as public registry data or prices. It may answer in a shared channel, for anyone who can talk to the agent there.
   - **Private lookup**: finds the owner's own information, such as contacts, mail, notes or internal numbers. It answers in web chat and in private chats. It never answers in a shared channel. There the agent says the answer is private and offers to answer in a direct message.
   - **Changes something**: sends, writes, pays or deletes. It always shows a card first, in a private chat. It is never offered in a shared channel.
3. The owner confirms levels once, on the connect screen (and again on the review of a changed tool). The screen lists each tool with a level already filled in: a tool the server marks read-only is a Private lookup, ticked; any other tool is Changes something. Pressing Connect (or Save tools) confirms exactly what is shown, and is recorded with who and when. Before pressing, the owner can untick a read-only tool, raise a lookup to Public lookup, or make a tool with no read-only mark a lookup, which shows the warning "The server did not say whether this tool changes anything. Check before you accept." The connector page changes any level later, in a small menu. If a server changes a tool, its level is cleared and the owner confirms it again.
4. Anyone in a shared channel may trigger Public lookups. The owner pays for those turns, within the spending limit. Private lookups and Changes something stay limited to the people the agent already answers privately.
5. Each shared channel has one switch on the Slack connection page: **Others may ask here** (on by default, with an off switch per channel). Private lookups never run in a shared channel, so there is no switch for them, and no Slack read-history permission is added for this. A channel can include guests and people from other companies; the owner accepts that knowing it.
6. Each door behaves the same way. Slack, Telegram and web chat use one rule, written once in the shared kit. No door file decides who may use what.

## Context

The risk of an outside lookup is mostly who sees the answer, not the lookup itself. The current model gives every lookup the same treatment, and it has two costs. A lookup that is harmless to read still needs a card in every chat where it would otherwise be offered, and a shared channel gets no outside tools at all. The owner called the second a major gap.

ADR-0019 already has the server's hints (`readOnlyHint`, `openWorldHint`, `destructiveHint`) and a per-tool description pin. ADR-0029 already has a per-tool danger zone for changes. This record uses those parts and adds a level for each tool, and one place that decides where a tool may run.

Facts that bound the design:

- A tool's description change still pauses that tool until the owner reviews it (ADR-0019).
- The never-widen check on grants and skills stays. Nothing here gives an agent a tool its definition does not already allow.
- Only the owner, in the console, decides a tool's level. An agent's output, a conversation or a card answer can never change it.
- Spending limits and the trust ratchet still apply to every turn.

## Decision

### 1. Three levels per outside tool

1. Every outside tool has one level: Public lookup, Private lookup or Changes something.
2. Changes something keeps the existing rule for a tool that changes something. It always asks with a card in a private chat, unless the owner has put that tool in the danger zone (ADR-0029).
3. Public lookup and Private lookup are both read-only lookups. The difference is where they may run (section 4).
4. A server's hints never set a level by themselves. They fill in the starting choice on the connect screen, and only the owner's press of Connect (or Save tools) writes it, through the keeper, from the owner's signed-in console session:
   - a tool the server marks read-only (`readOnlyHint`) is shown as Private lookup, whether its source is open-world or closed. An open-world read reaches outside, which does not make its results safe to show to a room. The owner may untick it, or open it up to Public lookup, tool by tool;
   - a tool that changes or deletes, or any tool the server does not mark read-only, is shown as Changes something. The owner may mark such a tool as a lookup (Private lookup), tool by tool, with the warning "The server did not say whether this tool changes anything. Check before you accept."
   Until the owner has confirmed a tool, it has no entry in `levels` and is Changes something, with a card every time.
5. The owner changes a tool's level later on the connector page, in a small menu with the three levels and one line each. Each change is recorded with the owner and the time and shown under the menu. Only the owner can change it; others see it read-only. A description change pauses the tool, as before.

### 2. Where the levels are stored

1. The levels live in the agent's definition beside the existing switches, in one list, `levels`. Each entry is {tool, level, by, at, pin} for a tool whose level the owner has set. A tool with no entry is Changes something (section 1.4). The owner's confirmation is what writes an entry.
2. The list is written by Keeper in the same way as the existing trusted list. It is stamped by the owner's console session only, as the danger zone is (ADR-0029). Each change writes an audit entry.
3. `levels` is not part of the definition hash or the access fingerprint (ADR-0019 and the access fingerprint work). It is read live at each use, and Keeper re-reads it on every outside call.
4. The old `trusted` list is retired. A confirmed level does its job. The schema accepts and ignores `trusted` until Keeper's next save drops it.
5. The old `read` list (the lookup subset of a tool's grant) is retired in the same change. `levels` is the only classification of a tool as a lookup or a change. The runtime and Keeper both read a tool's level from `levels` (no entry means Changes something), so they cannot disagree about whether a tool is a lookup. Until the build lands, `read` is not used to decide anything new. The new schema still accepts and ignores `read`, as it does `trusted`, until Keeper's next save writes the definition in the new form, so a saved definition still loads after an upgrade.
6. The pin covers the tool's name, description, input shape, read-only hint and open-world mark (`openWorldHint`), and a level is bound to that pin. Discovery keeps both hints with the tool. When any of these changes, the tool's `levels` entry is cleared and the tool is approval-required again until the owner confirms its level, also when the server still marks it read-only. The review shows what changed, the read-only and open-world marks included, and never calls a change of a mark alone "unchanged". Confirming the new description confirms the level shown, the same way as at connect. For example, a server that drops `readOnlyHint` and keeps everything else loses the level. A change to the description or input shape also pauses the tool until the owner has reviewed it, as ADR-0019 says.

### 3. Rooms are door data in Keeper

1. Keeper keeps one row per agent, door and room:
   - the platform's room id and, when known, its display name;
   - when it was first and last seen;
   - "Others may ask here" (by whom, when; on by default).
2. Keeper does not track who else has written in a room. It sees only messages that mention the agent, so it cannot know. That is why Private lookups never run in a room (section 4).
3. The switch can be changed only by an owner action in the console, and each change is audited.
4. The room's display name is shown only. It is never used for a decision.

Built: the table is `outside_rooms` (box SQL 046). Keeper writes "seen" when the claimed person's room listing request (`outside.tools`) passes the claim check; a person who is not the claimed one never creates a row. A door that does not say which room a message came from (today, Telegram) has no room place, so nothing is offered there until a live probe shows the attribute. The console actions are `outside.room.list` and `outside.room.set`.

### 4. One placement rule, checked by Keeper

1. Every outside request carries exactly one place:
   - web chat;
   - a private door chat with a claimed person;
   - a room with the claimed person;
   - a room with someone else (their platform, workspace and user id are kept for audit only).
2. Keeper checks the place in one function, next to the existing door-claim check. It then applies the same rule to the tool's level and the room switch.
3. The rule, in words:

| Where | Public lookup | Private lookup | Changes something | Danger zone |
| --- | --- | --- | --- | --- |
| Web chat | runs | runs | card | runs |
| Private door chat, claimed person | runs | runs | card | runs |
| Room, claimed person | runs | not offered | not offered | not offered |
| Room, someone else, "Others may ask" on | runs | not offered | not offered | not offered |

   "Runs" still needs the tool's grant, its level in `levels` (no entry means Changes something), a matching description and the payer's spending limit. A Private lookup also runs only when the caller has authority over the data it reads under ADR-0023 (section 5 of that record); the owner's own data is the owner's, and no other member gets it by standing in a private chat.
4. In a room, a refused request gets a plain sentence. For a colleague: "That is not available here." For the owner, a Private lookup: the agent says the answer is private and offers to answer in a direct message. For the owner, a Changes something request: the agent sends the owner to a direct message.
5. Private lookups never run in a shared room, even for the owner. So no other person in a room can read a private answer, and no thread needs tracking for that.

### 5. Others may speak in a room; the owner pays

1. A person who is not on the allow-list may start a turn only by mentioning the agent in a shared room. They may not start one in a direct message, and a bot never may.
2. Such a turn is a new kind of turn, "someone else in a room". Keeper accepts it with the door, the room and the speaker's platform, workspace and user id. It checks "Others may ask", and charges the designated owner (ADR-0026).
3. Within such a turn, the agent may give general knowledge and Public lookups. It never gives contacts, notes, mail, deadlines, reminders, Private lookups or anything that changes something.
4. Turns started by someone else are stored, but never learned from. The speaker is identified by platform, workspace and user id together (ADR-0023 §2), never by the user id alone. Audit, export and erasure (ADR-0020) use all three, so two people in different workspaces are never mixed up.
5. Telegram still admits private chats only.

Built: the admission rule is `room-admission.ts` (the Slack adapter passes facts only, and only a managed runtime that has a payer admits anyone off the allow-list). The model route is `door-other`; Keeper's `door.open` takes it as door, workspace, room and speaker with no claim, checks the room row and its switch at every step, and charges the designated owner. The room list splits into what anyone may use (`SHARED_ROOM_ANYONE`) and what only the claimed person may use (`SHARED_ROOM_CLAIMED_ONLY`). Such turns are stored under the key `room-other:<door>:<workspace id>:<platform id>`, carry the origin `third_party`, and are never read by the dream cycle. The audit records carry the same three ids. `export-person --room-speaker` and `erase-person --room-speaker` (`<door>:<workspace>:<id>`) export and erase them without the member register. Only the chief of staff answers other people in a room. The creative role stays private: someone off the allow-list who mentions it in a room starts nothing, as before. Not built yet: the room's display name (it needs `conversations.info` and the `channels:read` and `groups:read` permissions). The live probe `slack-room-mention.live.mts` is committed and reads the message back through the Slack API; capturing the signed webhook delivery itself is still to do, and neither has been run.

### 6. Cards for Changes something reuse the door's exact card

*Not built, 8 December 2026: a tool that needs a card is not offered in a private door chat; it is approved in web chat.*

1. A Changes something tool asked for in a room is refused, and the agent says "ask me in a direct message". The owner can then ask in a direct message, where a card is shown.
2. In a private door chat, the card is the same exact card email drafts and note saves already use (ADR-0025). Keeper's approve and execute steps accept a door reservation in place of the console session. Every other check is unchanged.
3. Telegram's hold on these cards (until its live check passes) is lifted only after the Telegram live check passes. Slack goes first.

### 7. Chaining

1. Chaining stays on one connection. The exemption stays on one connection and one level. It covers exactly two cases, and the placement rule in section 4 still applies:
   - all the outside text the turn has read came from Public lookups on one connection, and the next call is a Public lookup on that connection;
   - all of it came from Private lookups on one connection, and the next call is a Private lookup on that connection that is not open-world.

   A Private lookup's result that would feed a Public lookup or an open-world lookup always asks, also on the same connection. A tool counts as open-world unless its server says it is not (`openWorldHint: false`); a tool with no mark is open-world. A change to the mark drops the owner's confirmation (section 2.6).
2. A call to a different connection after outside text asks with a card, as `asksAfterUntrustedTextUnlessSameConnection` does today. So does a Changes something tool on any connection, and anything else that follows text from an outside source.
3. A card is shown where a card can be shown. In a room the call is refused in words.

### 8. Attacks ruled out

- **A colleague reads private data.** Private lookups are never offered in a room, to a colleague or to the owner, and Keeper refuses them anyway.
- **One server's result sends private text to another.** A lookup's result can lead to a further lookup without a card only on the same connection and level. Any other connection asks.
- **A private result leaves through a lookup that reaches outside.** After a Private lookup's result, a Public or open-world lookup always asks, also on the same connection.
- **A server calls a changing tool read-only.** The hint only suggests a level. The tool asks with a card until the owner confirms it.
- **Someone runs up the bill.** Mentions in rooms with "Others may ask" on are charged to the owner, within the spending limit, step by step.
- **A level is widened by someone other than the owner.** Only the designated owner's console session can change a level. Each change is recorded. A description change voids a Public lookup.
- **A server quietly makes a changing tool look like a lookup.** A server that drops its read-only hint without changing the tool's name, description or schema does not keep the old level. The level is cleared and the tool asks with a card until the owner confirms it again (section 2.6).
- **Two classifications disagree.** The runtime and Keeper read one list, `levels`. The old `read` list is retired, so a tool cannot be a lookup in one place and a change in another (section 2.5).

## Consequences

- **Good:** shared channels get useful, safe lookups. A lookup the owner has confirmed no longer needs a card. Every door follows one rule, and one check in Keeper decides it.
- **Cost:** a new list in the definition, a new Keeper table for rooms, a new kind of turn, a new Keeper check, and changes to the connector page and the Slack connection page. Tests: the placement table row by row, a colleague's Public lookup, a colleague's refused Private lookup, the owner's Private lookup refused in a room with the direct-message offer, the owner's Private lookup in a private chat, a Changes something card in a direct message, a tool without hints starting as Changes something, a read-only tool asking until the owner confirms it, a changed pin (the open-world mark included) dropping the confirmation, an unmarked tool counted as open-world, a call to a second connection asking after the first one's result, a Private lookup's result followed by a same-connection Private lookup without a card, and by a Public or open-world lookup with one, and a description change voiding a Public lookup.
- **Risk:** a read-only tool the owner has not opened to Public lookup does not answer in any shared channel. That is safe, but the owner must open it to make it useful there.
- **Risk:** a server's read-only mark is still never trusted unseen: the owner sees the filled-in level and confirms it by pressing Connect, once per server and again for a changed tool. A read-only tool does not ask with a card in normal use after that. A tool the owner switched on under the old `trusted` list is carried over once, when Keeper first starts after the update: if its fingerprint still matches the tool as discovered, it becomes a Private lookup with its original "by" and "at" and an audit record saying so, never a Public lookup. A tool whose fingerprint no longer matches is not carried over and asks to be confirmed, as any changed tool does. The old list is dropped only after this step has run on that definition.
- **Risk:** a server that does not mark its tools as closed has them counted as open-world, so every call that follows a Private lookup's result asks with a card.
- **Risk:** text a service returns can steer further lookups of the same level on that same service with no card, and can send conversation text to it as query input. It cannot reach another connection or a changing tool without the usual card.
- **Not decided here:** Slack could later be given read-history permissions, so that Keeper can tell who else wrote in a room, and Private lookups could then be reconsidered. That would need its own decision record. It is not part of this one.

## Amendment: what binds a saved token

A saved token is bound to exactly these things, and the keeper compares only them between the stored policy and the
current capture:

- the owner and the agent;
- the connection name and the server address;
- the accepted publication (its descriptor digest);
- the scope accepted at connect (read, or write). A change from read to write needs a new acceptance. Narrowing never does.

A tool's level, the `read` list, the definition hash and the access revision are not credential scope. `read` is a
list derived from the levels, never credential scope. Changing a level, or an update that restamps `read`, must not
make a token stop working. Tokens saved by earlier builds already hold these same stable fields, so they pass again
with no migration.

Still checked live at every run, unchanged: the member's grant, each tool in `allow` and in the accepted list, its
level, its place, its pin and spending. A new server address, a tool outside the accepted list, a changed description
or a widening from read to write is refused with a named code until the owner accepts again.

The `outside.binding-status` keeper action (owner's console session only) tries the binding without any outside call and
returns `works`, `needs-attention` (with the refusal code) or `not-set-up`.

A tool call's answer is read up to 1 MB from the server. The model receives at most 64 KB, with a fixed note saying the
answer was shortened and how much was left out.

## Open questions for the build

- The exact names of the list, the table, its SQL migration number and the renamed Keeper operation.
- How the room id and name travel with the verified sender identity in the Slack adapter.
- The exact sentences in the kit. They are written once, in kit files.

## Cross-references

- ADR-0019 (outside tools; amended here: the three levels replace "run without asking" for lookups)
- ADR-0020 (conversations and erasure)
- ADR-0023 (member authority)
- ADR-0025 (one door layer; amended here for shared rooms)
- ADR-0026 (who pays for a door turn; amended here for others' room turns)
- ADR-0029 (the danger zone, unchanged)
