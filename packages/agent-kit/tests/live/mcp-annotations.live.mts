/**
 * tests/live/mcp-annotations.live.mts: the LIVE probe for what a real MCP server says in a tool's `annotations`.
 *
 * NOT part of `pnpm test`: it calls a real public MCP server. Run it by hand whenever you touch how discovery reads
 * `readOnlyHint`, `openWorldHint` or `destructiveHint` (`services/keeper/lib/outside-custody.ts`):
 *
 *     npx tsx packages/agent-kit/tests/live/mcp-annotations.live.mts [https://server.example/mcp]
 *
 * WHY. These hints are suggestions and part of a tool's pin: a read-only `true` is suggested as a Private lookup, and a
 * change to the read-only or open-world mark voids the owner's confirmation. A fixture only shows what we believe a server sends. This asks a real one, prints
 * what each tool carries, and fails when a hint is present with a type the discovery code would not understand.
 * The hints grant nothing: no tool starts as a lookup.
 *
 * Default server: DeepWiki's public MCP endpoint (no key needed). Pass another address as the first argument.
 */
const url = process.argv[2] ?? "https://mcp.deepwiki.com/mcp";
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

async function rpc(body: unknown, session?: string): Promise<{ json: any; session?: string }> {
  const response = await fetch(url, { method: "POST", headers: { ...HEADERS, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? ""
    : text;
  return { json: data ? JSON.parse(data) : null, session: response.headers.get("mcp-session-id") ?? session };
}

const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lares-probe", version: "0" } } });
await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, init.session).catch(() => undefined);
const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, init.session);
const tools: Array<{ name: string; annotations?: Record<string, unknown> }> = listed.json?.result?.tools ?? [];
if (tools.length === 0) { console.error("no tools listed"); process.exit(1); }

let bad = 0;
for (const tool of tools) {
  const a = tool.annotations;
  const hints = ["readOnlyHint", "openWorldHint", "destructiveHint"].map((k) => `${k}=${a && k in a ? JSON.stringify(a[k]) : "absent"}`);
  const wrong = a === undefined ? [] : ["readOnlyHint", "openWorldHint", "destructiveHint"].filter((k) => k in a && typeof a[k] !== "boolean");
  const suggested = a?.readOnlyHint === true ? "Private lookup" : "nothing";
  console.log(`${tool.name}: ${hints.join(" ")} -> suggested: ${suggested}${wrong.length ? `   NOT A BOOLEAN: ${wrong.join(", ")}` : ""}`);
  bad += wrong.length;
}
console.log(`${tools.length} tools; ${tools.filter((t) => t.annotations?.readOnlyHint === true).length} marked read-only; ${bad} hint(s) of the wrong type`);
process.exit(bad === 0 ? 0 : 1);
