// The one rule for "what a conversation's access depends on" (ADR-0036). No I/O and no Node imports, so the
// server (definition.ts, which hashes this view) and the console's pages (which compare two of them) read
// the same function. Do not copy it.
import type { AgentDefinition } from "./definition.js";

/** Fields that only change how the agent talks or when and where it speaks up. An edit to these
 *  alone must not end an open web chat. Every other field, including any added later, counts
 *  towards the access fingerprint (privacy first: when in doubt the chat ends). */
export const TALK_ONLY_FIELDS = ["display", "description", "gender", "language", "duties", "schedules", "delivery"] as const;

/** The definition without its talk-only fields: the part a conversation's access depends on. */
export function accessViewOf(definition: AgentDefinition): Record<string, unknown> {
  const view: Record<string, unknown> = { ...definition };
  // The owner's tool levels stay out: they are read live and re-checked by Keeper on every call.
  if (definition.outsideTools !== undefined)
    view.outsideTools = definition.outsideTools.map(({ tools: { levels: _levels, ...tools }, ...entry }) => ({ ...entry, tools }));
  for (const key of TALK_ONLY_FIELDS) delete view[key];
  return view;
}

/** Deep, key-sorted clone for canonical JSON. `JSON.stringify(value, keyArray)` is NOT a
 *  recursive key filter — it applies the SAME allowlist at every nesting level, so a top-level
 *  `Object.keys(definition)` allowlist would silently blank out `grants[].capability`,
 *  `autonomy.<capability>`, `schedules.<name>.on`, and every other nested field (verified
 *  against this repo's Node: `JSON.stringify({grants:[{capability:"gmail"}]}, ["grants"])` →
 *  `'{"grants":[{}]}'`). That would make the hash blind to exactly the fields whose drift
 *  matters most — a widened grant, a flipped autonomy level. Sorting keys recursively instead
 *  keeps the hash stable under key order AND sensitive to every field's value. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/** True when saving `unsaved` over `saved` changes what the agent may use, so open web chats end.
 *  The same comparison `accessHashOf` makes, without the hash (advice for a page; the server decides). */
export function savingEndsChats(saved: AgentDefinition, unsaved: AgentDefinition): boolean {
  return JSON.stringify(canonicalize(accessViewOf(saved))) !== JSON.stringify(canonicalize(accessViewOf(unsaved)));
}
