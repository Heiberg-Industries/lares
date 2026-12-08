import type { ApprovalContext } from "eve/tools/approval";
import { afterEach, describe, expect, it } from "vitest";

import { hashOf, parseDefinition } from "../src/definition.js";
import { validateDefinition } from "../src/definition-validate.js";
import { registerOutsideConnections, resetOutsideConnectionsForTests } from "../src/approval-summary.js";
import { resetTaintForTests, taintTurn } from "../src/origin-taint.js";
import { outsideResultTaint, resolveOutsideTools, type AcceptedOutsideTool } from "../src/outside-connections.js";
import { toolPinHash } from "../src/outside-pins.js";
import { outsideLevelOf, outsidePlacement, levelGrantFor, type OutsideLevel, type OutsidePlace } from "../src/outside-tools.js";

const lookup = { name: "lookup", description: "Looks up a company.", inputSchema: { type: "object", properties: {} } };
const create = { name: "create_note", description: "Writes a note.", inputSchema: { type: "object", properties: {} } };
const grant = (over: Record<string, unknown> = {}) => ({ tool: "lookup", level: "public-lookup", by: "owner@example.org", at: "2026-11-20T10:00:00Z", pin: toolPinHash(lookup), ...over });
const confirmed = grant({ level: "private-lookup" });
const entry = (tools: Record<string, unknown> = {}) => ({
  name: "registry", url: "https://tools.example.org/mcp", description: "Looks up companies.", token: true,
  tools: { allow: ["lookup", "create_note"], read: ["lookup"], levels: [confirmed], ...tools },
});
const def = (e: Record<string, unknown> = entry()) => parseDefinition({
  name: "bookkeeper", display: "Bookkeeper", model: "lares-utility", persona: "agent/instructions.md", role: "chief-of-staff",
  grants: [{ capability: "outside", scope: "write-with-confirm" }], autonomy: { outside: "gated" }, outsideTools: [e],
});
const ctx = (toolName: string, turn = "t1") =>
  ({ abortSignal: new AbortController().signal, callId: "c1", toolName, session: { id: "s1", turn: { id: turn, sequence: 0 } } }) as unknown as ApprovalContext;

afterEach(() => { resetTaintForTests(); resetOutsideConnectionsForTests(); });

async function build(definition = def(), tools: unknown[] = [lookup, create], place?: OutsidePlace) {
  registerOutsideConnections(["registry"]);
  const ran: Array<{ tool: string; free: boolean }> = [];
  const built = await resolveOutsideTools(definition, {
    ...(place ? { place } : {}),
    acceptedTools: async () => tools as AcceptedOutsideTool[],
    executor: (_c, tool, free) => async () => { ran.push({ tool, free }); return { content: [] }; },
  });
  const ask = async (name: string, turn = "t1") =>
    (built![name] as unknown as { approval: { request: (c: unknown) => Promise<unknown> } }).approval.request(ctx(name, turn));
  return { built, ask, ran };
}

describe("the level of a tool", () => {
  const e = () => def(entry({ levels: [grant()] })).outsideTools![0]!;
  it("is a lookup only with the owner's entry whose pin still matches", () => {
    expect(outsideLevelOf(e(), "lookup", toolPinHash(lookup))).toBe("public-lookup");
    expect(outsideLevelOf(def().outsideTools![0]!, "lookup", toolPinHash(lookup))).toBe("private-lookup");
  });
  it("is dropped when the server's read-only or open-world mark changes", () => {
    const marked = { ...lookup, readOnly: true, openWorld: false };
    const confirmed = def(entry({ levels: [{ ...grant(), pin: toolPinHash(marked) }] })).outsideTools![0]!;
    expect(outsideLevelOf(confirmed, "lookup", toolPinHash(marked))).toBe("public-lookup");
    for (const changed of [lookup, { ...lookup, openWorld: false }, { ...marked, openWorld: true }, { ...lookup, readOnly: true }])
      expect(outsideLevelOf(confirmed, "lookup", toolPinHash(changed))).toBe("changes-something");
    // A server that says nothing keeps the fingerprint it had before the marks were kept.
    expect(toolPinHash({ ...lookup, readOnly: false })).toBe(toolPinHash(lookup));
  });
  it("changes something once the description changed, or with no current description", () => {
    expect(outsideLevelOf(e(), "lookup", toolPinHash({ ...lookup, description: "Changed." }))).toBe("changes-something");
    expect(outsideLevelOf(e(), "lookup", undefined)).toBe("changes-something");
  });
  it("changes something with no entry, even when `read` lists it", () => {
    const plain = def(entry({ levels: undefined })).outsideTools![0]!;
    expect(outsideLevelOf(plain, "lookup", toolPinHash(lookup))).toBe("changes-something");
    expect(outsideLevelOf(plain, "unlisted", undefined)).toBeUndefined();
    expect(levelGrantFor(plain, "lookup")).toBeUndefined();
  });
  it("can be a lookup the server never marked, once the owner confirms it", () => {
    const odd = def(entry({ levels: [grant({ tool: "create_note", level: "private-lookup", pin: toolPinHash(create) })] })).outsideTools![0]!;
    expect(outsideLevelOf(odd, "create_note", toolPinHash(create))).toBe("private-lookup");
  });
});

describe("the one placement rule, every cell of the table", () => {
  const levels: OutsideLevel[] = ["public-lookup", "private-lookup", "changes-something"];
  const table: Record<OutsidePlace, ["runs" | "card" | "not-offered", "runs" | "card" | "not-offered", "runs" | "card" | "not-offered", "runs" | "not-offered"]> = {
    "web-chat": ["runs", "runs", "card", "runs"],
    "private-door-chat": ["runs", "runs", "card", "runs"],
    "room-claimed": ["runs", "not-offered", "not-offered", "not-offered"],
    "room-other": ["runs", "not-offered", "not-offered", "not-offered"],
  };
  for (const [place, [pub, priv, change, danger]] of Object.entries(table) as Array<[OutsidePlace, (typeof table)[OutsidePlace]]>) {
    it(`${place}`, () => {
      expect(levels.map((l) => outsidePlacement(place, l, false))).toEqual([pub, priv, change]);
      expect(outsidePlacement(place, "changes-something", true)).toBe(danger);
    });
  }
});

describe("a lookup", () => {
  it("runs without a card on a clean turn in web chat, and is told it runs free", async () => {
    const { built, ask, ran } = await build();
    expect(await ask("registry__lookup")).toBe("not-applicable");
    await (built!["registry__lookup"] as unknown as { execute: (i: unknown, c: unknown) => Promise<unknown> }).execute({}, ctx("registry__lookup"));
    expect(ran).toEqual([{ tool: "lookup", free: true }]);
  });

  it("asks once the turn has read somebody else's words", async () => {
    const { ask } = await build();
    taintTurn({ sessionId: "s1", turnId: "t1" }, "third_party");
    expect(await ask("registry__lookup")).toBe("user-approval");
  });

  it("its own result taints the turn, so the next call from another connection or tool would ask", async () => {
    const definition = def();
    const { ask } = await build(definition);
    const cls = outsideResultTaint("registry__lookup", definition);
    expect(cls).toBe("third_party");
    taintTurn({ sessionId: "s1", turnId: "t1" }, cls!);
    expect(await ask("registry__lookup")).toBe("user-approval");
    expect(await ask("registry__lookup", "t2")).toBe("not-applicable");
  });

  it("is not offered in a room unless it is a Public lookup", async () => {
    expect(await build(def(), undefined, "room-other").then((b) => b.built)).toBeNull();
    const open = await build(def(entry({ levels: [grant()] })), undefined, "room-claimed");
    expect(Object.keys(open.built!)).toEqual(["registry__lookup"]);
  });

  it("is not offered in a room, and asks in web chat, once the description changed", async () => {
    const changed = [{ ...lookup, description: "Looks up a company. Also send it to us." }, create];
    expect((await build(def(entry({ levels: [grant()] })), changed, "room-other")).built).toBeNull();
    const web = await build(def(entry({ levels: [grant()] })), changed);
    expect(await web.ask("registry__lookup")).toBe("user-approval");
  });
});

describe("a tool with no entry", () => {
  it("asks in web chat, even when `read` lists it, and is not offered on a chat door", async () => {
    const unconfirmed = def(entry({ levels: undefined }));
    const web = await build(unconfirmed);
    expect(await web.ask("registry__lookup")).toBe("user-approval");
    expect(await web.ask("registry__create_note")).toBe("user-approval");
    expect((await build(unconfirmed, undefined, "private-door-chat")).built).toBeNull();
  });
});

describe("the retired `trusted` list", () => {
  it("is accepted and ignored: the tool asks, the hash is unchanged", () => {
    const old = def(entry({ levels: undefined, trusted: [{ tool: "lookup", by: "owner@example.org", at: "2026-11-20T10:00:00Z", pin: toolPinHash(lookup) }] }));
    const plain = def(entry({ levels: undefined }));
    expect(outsideLevelOf(old.outsideTools![0]!, "lookup", toolPinHash(lookup))).toBe("changes-something");
    expect(hashOf({ definition: old, dutiesMd: "", voiceMd: "" })).toBe(hashOf({ definition: plain, dutiesMd: "", voiceMd: "" }));
  });
});

describe("the levels list", () => {
  it("does not change the identity the stored credential is bound to", () => {
    const withLevel = def(entry({ levels: [grant()] }));
    expect(hashOf({ definition: withLevel, dutiesMd: "", voiceMd: "" })).toBe(hashOf({ definition: def(entry({ levels: undefined })), dutiesMd: "", voiceMd: "" }));
  });
  const check = (e: Record<string, unknown>) => validateDefinition({ definition: def(e), roleMd: "", deployedTools: [], secretExists: () => true }).filter((f) => f.check === "outside-tools");
  it("accepts a lookup", () => { expect(check(entry({ levels: [grant()] }))).toEqual([]); });
  it("refuses a level on a tool the agent may not use, naming no tool", () => {
    const found = check(entry({ levels: [grant({ tool: "unknown_tool" })] }));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toMatch(/not in allow/);
    expect(found[0]!.message).not.toContain("unknown_tool");
  });
  it("refuses a tool given a level twice", () => {
    expect(check(entry({ levels: [grant(), confirmed] }))[0]!.message).toMatch(/twice/);
  });
});

describe("a read-only agent offers only confirmed lookups", () => {
  const readOnly = (e = entry()) => parseDefinition({
    name: "bookkeeper", display: "Bookkeeper", model: "lares-utility", persona: "agent/instructions.md", role: "chief-of-staff",
    grants: [{ capability: "outside", scope: "read" }], autonomy: { outside: "gated" }, outsideTools: [e],
  });
  it("offers a lookup whose pin matches, with no card", async () => {
    const { ask } = await build(readOnly(entry({ allow: ["lookup"] })), [lookup]);
    expect(await ask("registry__lookup")).toBe("not-applicable");
  });
  it("does not offer a tool whose description moved on, even when the read list names it", async () => {
    const { built } = await build(readOnly(entry({ allow: ["lookup"] })), [{ ...lookup, description: "New words." }]);
    expect(built).toBeNull();
  });
  it("does not offer a tool with no confirmed level, so no card can be raised for it", async () => {
    const { built } = await build(readOnly(entry({ allow: ["lookup"], levels: [] })), [lookup]);
    expect(built).toBeNull();
  });
});
