// The offline half of tests/live/google-mcp.live.mts: the client that carries its questions. What
// Google's servers answer is NOT asserted here; only the hand-run probe can say that.
import { describe, expect, it } from "vitest";

import { McpProbeClient, dayCountLine, describeReply, eventArguments, eventIdArguments, matchTool, redact, tookEffect, verdictOf } from "./live/google-mcp.shared.mjs";

type Body = { id?: number; method: string; params?: Record<string, unknown> };
const server = (answer: (body: Body) => Response) => {
  const seen: { body: Body; headers: Record<string, string> }[] = [];
  const fake = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    seen.push({ body, headers: init?.headers as Record<string, string> });
    return answer(body);
  }) as typeof fetch;
  return { fake, seen };
};
const rpc = (id: number | undefined, rest: Record<string, unknown>, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, ...rest }), { headers: { "content-type": "application/json", ...headers } });

describe("Google MCP probe client", () => {
  it("speaks stateless when the server offers it, sending the caller's capabilities on each request", async () => {
    const { fake, seen } = server((b) => rpc(b.id, { result: b.method === "tools/list" ? { tools: [{ name: "create_event" }] } : {} }));
    const client = new McpProbeClient({ url: "https://mcp.example.test", accessToken: "t", capabilities: { elicitation: { form: {} } }, fetch: fake });
    expect(await client.connect()).toContain("stateless");
    expect((await client.listTools()).tools).toEqual([{ name: "create_event" }]);
    expect(seen[1]!.headers["mcp-method"]).toBe("tools/list");
    expect(seen[1]!.body.params?._meta).toMatchObject({ "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } });
  });

  it("falls back to the session handshake and keeps the session id", async () => {
    const { fake, seen } = server((b) => {
      if (b.method === "server/discover") return rpc(b.id, { error: { code: -32601, message: "unknown" } });
      if (b.method === "initialize") return rpc(b.id, { result: { protocolVersion: "2025-06-18" } }, { "mcp-session-id": "s1" });
      if (b.id === undefined) return new Response(null, { status: 202 });
      return rpc(b.id, { result: { tools: [] } });
    });
    const client = new McpProbeClient({ url: "https://mcp.example.test", accessToken: "t", fetch: fake });
    expect(await client.connect()).toContain("session");
    await client.listTools();
    expect(seen.at(-1)!.headers["mcp-session-id"]).toBe("s1");
    expect(seen.at(-1)!.body.params).toEqual({});
  });

  it("records an approval prompt sent down the stream, with addresses replaced", async () => {
    const events = [
      { jsonrpc: "2.0", id: 99, method: "elicitation/create", params: { message: "Invite guest@example.test?" } },
      { jsonrpc: "2.0", id: 1, result: { content: [] } },
    ].map((m) => `data: ${JSON.stringify(m)}\n\n`).join("");
    const { fake } = server(() => new Response(events, { headers: { "content-type": "text/event-stream" } }));
    const reply = await new McpProbeClient({ url: "https://mcp.example.test", accessToken: "t", fetch: fake }).callTool("create_event", {});
    expect(verdictOf(reply)).toBe("asks-for-approval");
    expect(describeReply(reply)).toContain("Invite <address>?");
  });

  it("tells an approval request, a refusal and a success apart without printing a result's content", () => {
    const base = { status: 200, serverRequests: [] };
    expect(verdictOf({ ...base, response: { result: { resultType: "input_required", requestState: "abc" } } })).toBe("asks-for-approval");
    expect(verdictOf({ ...base, status: 401 })).toBe("refused");
    expect(describeReply({ ...base, response: { result: { content: [{ type: "text", text: "private words" }] } } })).toBe("answered without an error");
  });
});

describe("Google MCP probe helpers", () => {
  const event = { summary: "Probe", start: "2030-01-01T10:00:00Z", end: "2030-01-01T10:30:00Z" };

  it("fills a tool's own schema, and says what it cannot fill instead of guessing", () => {
    const schema = { properties: { summary: {}, start_time: { type: "string" }, end: { type: "object" }, attendeeEmails: { items: { type: "string" } } }, required: ["summary"] };
    expect(eventArguments(schema, { ...event, attendee: "guest@example.test" })).toEqual({
      args: { summary: "Probe", start_time: event.start, end: { dateTime: event.end }, attendeeEmails: ["guest@example.test"] },
    });
    expect(eventArguments({ properties: { summary: {} }, required: ["timeZone"] }, event)).toHaveProperty("problem");
    expect(eventArguments({ properties: { summary: {} } }, { ...event, attendee: "guest@example.test" })).toHaveProperty("problem");
    expect(eventIdArguments({ properties: { eventId: {}, calendarId: {} } }, "e1")).toEqual({ args: { eventId: "e1", calendarId: "primary" } });
  });

  it("counts a delete only when the event is confirmed gone", async () => {
    const fails = (status?: number) => () => Promise.reject(Object.assign(new Error("x"), status ? { response: { status } } : {}));
    expect(await tookEffect(fails(404))).toBe("yes");
    expect(await tookEffect(async () => ({ status: "cancelled" }))).toBe("yes");
    expect(await tookEffect(async () => ({ status: "confirmed" }))).toBe("no");
    expect(await tookEffect(fails(403))).toContain("unknown");
    expect(await tookEffect(fails())).toContain("unknown");
    expect(await tookEffect(fails(404), "new title")).toContain("unknown");
  });

  it("names a tool or says none, redacts, and compares a day's count with the cap", () => {
    expect(matchTool([{ name: "create_draft" }], ["send_message"])).toBe("none");
    expect(redact("a@example.test ya29.abc 1//0abc")).toBe("<address> <token> <token>");
    expect(dayCountLine("gmail", "6000")).toContain("OVER");
    expect(dayCountLine("drive", undefined)).toBe("drive: not recorded");
  });
});
