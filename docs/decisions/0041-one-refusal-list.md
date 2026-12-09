# ADR 0041 — One refusal list

**Date:** 2026-12-08
**Status:** Accepted
**Relates to:** ADR-0037 (outside tools in channels, section 4.4), ADR-0019 (integrations)

## Context

When Lares refused an outside tool, nobody learned why. The keeper log said only `error`, because the broker logs a code only if it is on its own closed set and the outside refusal codes (`exchange.*`, `claim.*`, `device-issue.*` and the rest) were not. The agent dropped a connection whose catalog could not be read without a word, and a Private lookup asked for in a room was never shown to the model at all. The model then invented a reason. A size limit on an outside answer took a day to find.

## Decision

1. **One closed list in the shared kit** (`packages/agent-kit/src/refusals.ts`). Each entry is a code (exact, or a `family.*`), the line for the keeper log, the sentence for the person, and what the owner does. Lookup is exact first, then family.
2. **Keeper logs every outside refusal under its code** as `operation, code, ms`, when the list knows the code. A code the list does not know is logged as the fixed word `error`. Request content is never logged, and neither the sentences nor the log lines carry any.
3. **A test fails when a refusal code has no entry.** It reads every code the custody code can raise and checks each against the list.
4. **The agent never drops a refusal in silence.** A connection whose catalog cannot be read is named to the model with the kit sentence, and the session keeps running. In a room, a tool that placement withholds stays visible to the model as a tool that only returns the kit sentence (ADR-0037 section 4.4): the owner is told a Private lookup is private and offered a direct message, or that a change belongs in a direct message; anyone else hears "That is not available here." Nothing is sent to Keeper and nothing runs.
5. **Doors add no wording.** Slack, Telegram and web chat reach the person through these same sentences. The door constants that existed before (the room and card sentences, the Telegram approval sentence) now live in the list and are re-exported from their old places.

## Not changed

Placement itself: what runs where stays exactly as ADR-0037 section 4. Only what the model is told about a withheld tool changes.

## Consequences

- A new refusal code is one entry in one file, with a test that fails until it is added.
- A colleague in a room can see that a withheld tool exists, by name, but not its description.
- An exact entry (`exchange.12`) can sit beside its family and give a more useful sentence than the family's.
