// The pure rules the connector page uses to show what a save will do, before it is pressed. The keeper decides what is
// saved; these only tell the owner in advance, from the same facts (the confirmed levels and the agent's outside access).
import type { AgentUse, ToolLevel } from "./outside-connector-view";
import { canonicalText } from "./outside-tools-words";

type Tool = AgentUse["tools"][number];

/** The badge beside a tool follows the confirmed level, never the server's own read-only mark. */
export function badgeKind(level: ToolLevel | null | undefined): "read" | "change" {
  return level && level !== "changes-something" ? "read" : "change";
}

/** Tools a save would take off a read-only agent: they are a lookup now and the chosen level makes them change something. */
export function toolsLost(use: Pick<AgentUse, "readOnly" | "tools">, chosen: Readonly<Record<string, ToolLevel>>): string[] {
  if (!use.readOnly) return [];
  return use.tools.filter(t => !!t.level && chosen[t.name] === "changes-something").map(t => t.name);
}

export interface SeenTool { name: string; description?: string; inputSchema?: unknown; readOnly?: boolean; openWorld?: boolean }

/** True when the server still says exactly what the agent accepted for this tool, so its confirmed level can stay. */
export function sameAsAccepted(t: Tool, seen: SeenTool): boolean {
  const a = t.accepted;
  return !!(t.level && a && (a.description ?? "") === (seen.description ?? "") && canonicalText(a.inputSchema ?? null) === canonicalText(seen.inputSchema ?? null)
    && (a.readOnly === true) === (seen.readOnly === true) && a.openWorld === seen.openWorld);
}

/**
 * After a token is replaced: the tools that keep their level and need no question, and the ones the owner must look at (new or changed).
 * A tool is folded only when it is unchanged for every selected agent that uses it; one changed agent makes it a question for all.
 */
export function splitForReplacement(perAgent: readonly (readonly Tool[])[], seen: readonly SeenTool[]): { unchanged: string[]; asks: string[] } {
  const unchanged: string[] = [], asks: string[] = [];
  for (const s of seen) {
    const holders = perAgent.map(tools => tools.find(t => t.name === s.name)).filter((t): t is Tool => !!t);
    (holders.length > 0 && holders.every(t => sameAsAccepted(t, s)) ? unchanged : asks).push(s.name);
  }
  return { unchanged, asks };
}

/** Names of tools the owner was shown that the server no longer offers. Every shown tool counts, ticked or not. */
export function missingShown(shown: readonly { name: string }[], now: readonly { name: string }[]): string[] {
  const have = new Set(now.map(t => t.name));
  return shown.filter(t => !have.has(t.name)).map(t => t.name);
}

/** The refusal for a tool that vanished between Find tools and the save. Nothing is activated for the agent being looked up; agents already done stay done. */
export function vanished(names: readonly string[]): { ok: false; message: string; retryable: false } {
  return { ok: false, retryable: false, message: `The server no longer offers ${names.join(", ")}, which you were shown. Nothing was activated for this agent, and any agent listed as done before this one keeps its access. Review again: press Find tools to read the current list.` };
}
