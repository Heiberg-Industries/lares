/**
 * The read-only entry for the Notion People sync: `listPeople` only. There is no create, update or
 * delete reachable from this module, so "the projection never writes back to the source" is a
 * property of what can be imported, not a rule to remember.
 */
export { makeTwentyPeopleSource as makeCrmPeopleSource, toSourcePerson, TWENTY_SOURCE } from "./twenty/source-people.js";
export type { TwentyPeopleOptions as CrmPeopleOptions, SourcePerson } from "./twenty/source-people.js";
