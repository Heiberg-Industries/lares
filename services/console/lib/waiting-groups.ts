/** Pure and server-safe: shared by the Reviews list (client) and Home (server). */
import type { Unreadable, UnreadableKind } from "./waiting";

const REASON: Record<UnreadableKind, string> = {
  timeout: "did not answer in time",
  refused: "refused the console's request",
  unreachable: "could not be reached",
  "not-found": "returned an error",
  error: "returned an error",
};

/** Agents grouped by the owner-language reason, in a fixed order; an agent is named once. */
export function unreadableGroups(unreadable: readonly Unreadable[]): { reason: string; agents: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const { agent, kind } of unreadable) {
    const list = groups.get(REASON[kind]) ?? [];
    if (!list.includes(agent)) list.push(agent);
    groups.set(REASON[kind], list);
  }
  return [...groups].map(([reason, agents]) => ({ reason, agents }));
}
