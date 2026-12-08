/**
 * WHO MAY START A TURN, once, for every door (ADR-0037 section 5, ADR-0025 rule 1).
 *
 * A door adapter passes only facts it read from the platform event; the rule is here.
 *  - a bot, or an author that is not a person, starts nothing;
 *  - a person on the allow-list starts a turn anywhere the door hears;
 *  - anyone else may start a turn only by mentioning the agent in a shared room: never in a
 *    direct message or private chat. Such a turn is "someone else in a room": the designated owner
 *    pays (Keeper checks the room's switch), it offers only what anyone may use, and it is never learned from.
 *
 * NO IMPORTS ON PURPOSE.
 */
export type SpeakerFacts = Readonly<{
  /** The author is a person (not a bot, an app or a webhook). */
  human: boolean;
  /** The person's platform id is on this door's allow-list. */
  allowed: boolean;
  /** The chat is a private chat (a direct message), as the door's table says. */
  privateChat: boolean;
  /** The message mentions the agent. */
  mention: boolean;
  /** Someone can be charged for a turn of another person: a managed runtime, where Keeper finds the payer.
   *  Without one, only the allow-list may start a turn, as before. */
  payer: boolean;
}>;

export type Admission = 'allowed' | 'room-other' | 'refuse';

export function admitSpeaker(facts: SpeakerFacts): Admission {
  if (!facts.human) return 'refuse';
  if (facts.allowed) return 'allowed';
  return facts.payer && !facts.privateChat && facts.mention ? 'room-other' : 'refuse';
}
