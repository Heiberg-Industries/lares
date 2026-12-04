/**
 * The ONE list of supported languages, as the console sees it (brief language, agent form).
 * It mirrors `LANGUAGES` in `packages/compose-contract/src/index.ts`; adding a language means one
 * line there and one here, and the drift test fails until both agree.
 *
 *  — the brief languages the console offers, in a module with NO database import.
 *
 * `components/BriefLanguageControl.tsx` is a client component; anything it imports lands in the
 * browser bundle, and `lib/brief-settings.ts` reaches `pg` through `./db` — `next build` refuses
 * that ("Can't resolve 'fs' / 'net' / 'tls'"), and neither vitest nor tsc can see it. So the list
 * lives here, and `lib/brief-settings.ts` re-exports it for server-side callers.
 *
 * `BRIEF_LANGUAGES_MIRROR` MIRRORS, does not import, `packages/compose-contract`'s
 * own `LANGUAGES` (ADR-0014 rule 12); `tests/engine-drift.test.ts` reads the agent side's
 * source as TEXT and fails the day the two lists disagree. The display name per code is this
 * side's own.
 */
export const BRIEF_LANGUAGES_MIRROR = [
  { code: "en", name: "English — default", english: "English" },
  { code: "nb", name: "Norsk bokmål", english: "Norwegian" },
  { code: "sv", name: "Svenska", english: "Swedish" },
  { code: "da", name: "Dansk", english: "Danish" },
  { code: "fi", name: "Suomi", english: "Finnish" },
  { code: "de", name: "Deutsch", english: "German" },
  { code: "fr", name: "Français", english: "French" },
  { code: "es", name: "Español", english: "Spanish" },
] as const;

export type BriefLanguageCode = (typeof BRIEF_LANGUAGES_MIRROR)[number]["code"];

export function isBriefLanguageCode(x: string): x is BriefLanguageCode {
  return (BRIEF_LANGUAGES_MIRROR as readonly { code: string }[]).some((l) => l.code === x);
}
