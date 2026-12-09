// What the connector pages show about which agents use a connector, read from the agents' saved definitions
// (the same source the agent pages read). A connector is matched to an agent's declaration by its technical name.
import { toolPinHash, type ListedTool } from "@lares/agent-kit/outside-pins";
import { pool } from "./db";

export type ToolLevel = "public-lookup" | "private-lookup" | "changes-something";

export interface AgentUse {
  agent: string;
  displayName: string;
  needsKey: boolean;
  /** The agent's outside access is read-only: a tool that stops being a lookup is taken off it when saved. */
  readOnly?: boolean;
  /** `danger`: the designated owner let this tool, which changes something, run without asking (`on`), or did and the tool's description changed since,
   *  so it is switched off again (`changed`). */
  tools: { name: string; /** What the server claimed (its read-only mark); used when saving an agent's read subset. */ kind: "read" | "change";
    /** What the tool is now, from the owner's confirmed level (none, or a stale one, means it changes something); used by the danger zone. */ changes?: boolean; marked?: boolean; danger?: "on" | "changed" | null;
    /** The level the owner confirmed (`levels` in the definition), with who and when. Absent: nothing confirmed, so the tool changes something. */
    level?: { level: ToolLevel; by: string; at: string } | null;
    /** The description the agent has accepted for this tool, so a token replacement can tell whether the server still says the same. */
    accepted?: { description?: string; inputSchema?: unknown; readOnly?: boolean; openWorld?: boolean } }[];
}

type Declared = { name?: unknown; token?: unknown; tools?: { allow?: unknown; read?: unknown; trusted?: unknown; danger?: unknown; levels?: unknown } };
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];

/** connector name -> the agents that have it. `null` when the definitions could not be read. The placeholder tool is never shown. */
export async function agentUsesByConnector(): Promise<Record<string, AgentUse[]> | null> {
  try {
    const { rows } = await pool.query<{ name: string; definition: { display?: unknown; outsideTools?: unknown; grants?: unknown } }>(
      `SELECT name, definition FROM agent_definitions
        WHERE status = 'valid' AND jsonb_typeof(definition->'outsideTools') = 'array' AND jsonb_array_length(definition->'outsideTools') > 0 ORDER BY name`);
    const out: Record<string, AgentUse[]> = {};
    // A danger-zone permission is bound to the description the owner typed the name against. If the stored description now hashes
    // differently (or is gone), the runtime has already stopped it, and the page says so instead of showing a live red badge.
    const pins = new Map<string, Map<string, string>>();
    // The server's marks come from the description the agent has accepted (the pin), so they follow a reviewed change; the definition's `read` list is only the fallback.
    const pinMarks = new Map<string, Map<string, boolean>>();
    const pinTools = new Map<string, Map<string, ListedTool>>();
    const wanted = rows.map(r => r.name);
    if (wanted.length > 0) {
      const found = await pool.query<{ agent: string; tool: string; pin_tools: unknown }>("SELECT agent, tool, pin_tools FROM outside_tool_pins WHERE agent = ANY($1::text[]) AND seen_hash IS NULL", [wanted]);
      for (const p of found.rows) {
        const byName = new Map<string, string>(), marks = new Map<string, boolean>(), listed = new Map<string, ListedTool>();
        if (Array.isArray(p.pin_tools)) for (const t of p.pin_tools as ListedTool[]) if (typeof t?.name === "string") { byName.set(t.name, toolPinHash(t)); marks.set(t.name, t.readOnly === true); listed.set(t.name, t); }
        pinTools.set(`${p.agent}\u0000${p.tool}`, listed);
        pins.set(`${p.agent}\u0000${p.tool}`, byName); pinMarks.set(`${p.agent}\u0000${p.tool}`, marks);
      }
    }
    for (const r of rows) {
      const list = Array.isArray(r.definition.outsideTools) ? r.definition.outsideTools as Declared[] : [];
      for (const s of list) {
        if (typeof s?.name !== "string") continue;
        const marked = new Set(strings(s.tools?.read));
        const dangerPins = new Map<string, string>(Array.isArray(s.tools?.danger) ? (s.tools.danger as { tool?: unknown; pin?: unknown }[]).flatMap(t => typeof t?.tool === "string" && typeof t?.pin === "string" ? [[t.tool, t.pin] as [string, string]] : []) : []);
        const confirmed = new Map<string, { level: ToolLevel; by: string; at: string }>();
        const now = pins.get(`${r.name}\u0000${s.name}`);
        // A confirmed level counts only while the tool still hashes to the description it was confirmed against, as the runtime checks.
        if (Array.isArray(s.tools?.levels)) for (const g of s.tools.levels as { tool?: unknown; level?: unknown; by?: unknown; at?: unknown; pin?: unknown }[])
          if (typeof g?.tool === "string" && (g.level === "public-lookup" || g.level === "private-lookup") && typeof g.by === "string" && typeof g.at === "string"
            && typeof g.pin === "string" && now?.get(g.tool) === g.pin) confirmed.set(g.tool, { level: g.level, by: g.by, at: g.at });
        const fresh = pinMarks.get(`${r.name}\u0000${s.name}`);
        const tools = strings(s.tools?.allow).filter(t => t !== "connect-pending").map(name => {
          const isMarked = fresh?.has(name) ? fresh.get(name) === true : marked.has(name);
          const level = confirmed.get(name) ?? null;
          // What the tool is now comes from the owner's confirmed level (none means it changes something), never from the server's own read-only mark.
          const changes = !level, bound = dangerPins.get(name);
          const danger = changes && bound !== undefined ? (now?.get(name) === bound ? "on" as const : "changed" as const) : null;
          const acc = pinTools.get(`${r.name}\u0000${s.name}`)?.get(name);
          const accepted = acc ? { ...(typeof acc.description === "string" ? { description: acc.description } : {}), inputSchema: acc.inputSchema,
            ...(acc.readOnly === true ? { readOnly: true } : {}), ...(typeof acc.openWorld === "boolean" ? { openWorld: acc.openWorld } : {}) } : undefined;
          return { name, kind: isMarked ? "read" as const : "change" as const, changes, danger, level, marked: isMarked, ...(accepted ? { accepted } : {}) };
        });
        (out[s.name] ??= []).push({ agent: r.name, displayName: typeof r.definition.display === "string" ? r.definition.display : r.name, needsKey: s.token === true, readOnly: Array.isArray(r.definition.grants) && (r.definition.grants as { capability?: unknown; scope?: unknown }[]).some(g => g?.capability === "outside" && g.scope === "read"), tools });
      }
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Per agent: the tool names that agent has read from this connector's server (the descriptions it pinned). Only these may be switched
 * on for it again; a tool it never read must go through discovery and review first. Empty when nothing was kept or it could not be read.
 */
export async function knownToolNames(agents: string[], slug: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  if (agents.length === 0) return out;
  try {
    const { rows } = await pool.query<{ agent: string; pin_tools: unknown }>("SELECT agent, pin_tools FROM outside_tool_pins WHERE agent = ANY($1::text[]) AND tool = $2 AND pin_tools IS NOT NULL", [agents, slug]);
    for (const r of rows) if (Array.isArray(r.pin_tools)) for (const t of r.pin_tools as { name?: unknown }[]) if (typeof t?.name === "string" && t.name !== "connect-pending") (out[r.agent] ??= []).push(t.name);
    return out;
  } catch {
    return {};
  }
}

/** For one agent: per connection, the tools in the danger zone whose stored fingerprint still matches the description the agent has stored. Empty when it cannot be read. */
export async function liveDangerTools(agent: string, declared: readonly { name: string; tools: { danger?: readonly { tool: string; pin: string }[] } }[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const wanted = declared.filter(d => (d.tools.danger ?? []).length > 0);
  if (wanted.length === 0) return out;
  try {
    const { rows } = await pool.query<{ tool: string; pin_tools: unknown }>("SELECT tool, pin_tools FROM outside_tool_pins WHERE agent = $1 AND seen_hash IS NULL", [agent]);
    for (const d of wanted) {
      const stored = rows.find(r => r.tool === d.name)?.pin_tools;
      const hashes = new Map<string, string>();
      if (Array.isArray(stored)) for (const t of stored as ListedTool[]) if (typeof t?.name === "string") hashes.set(t.name, toolPinHash(t));
      out[d.name] = (d.tools.danger ?? []).filter(g => hashes.get(g.tool) === g.pin).map(g => g.tool);
    }
  } catch { /* none shown as live */ }
  return out;
}
