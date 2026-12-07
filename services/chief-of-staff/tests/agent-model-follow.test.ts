import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the agent's model resolver does when the saved definition's model changes under a running
// conversation, as agent.ts wires it: the kit's real resolver, its real door route, a stand-in
// definition whose model this file edits, and no Keeper exchange.
const sessionState = vi.hoisted(() => new Map<string, unknown>());
vi.mock("eve/context", () => ({
  defineState: (key: string, initial: () => unknown) => ({
    get: () => (sessionState.has(key) ? sessionState.get(key) : initial()),
    update: (fn: (value: unknown) => unknown) => { sessionState.set(key, fn(sessionState.has(key) ? sessionState.get(key) : initial())); },
  }),
}));
vi.mock("@lares/agent-kit/private-console-surface", () => ({ verifyPrivateConsoleModel: async () => undefined, verifyPrivateConsoleSession: async () => false }));
vi.mock("eve/events", async (actual) => ({ ...(await actual<typeof import("eve/events")>()), position: (view: { line: number }) => view.line }));
vi.mock("../agent/lib/model-purpose.js", () => ({
  claimModelPurposeForInvocation: async () => undefined,
  prepareModelPurposeInvocation: () => undefined,
}));
vi.mock("@lares/agent-kit/door-model-authority", async (actual) => ({
  ...(await actual<typeof import("@lares/agent-kit/door-model-authority")>()),
  doorModelAuthority: { prepare: () => undefined, claim: async () => "none" },
}));
const definition = vi.hoisted(() => ({ model: "model-before-the-edit", fail: false, reads: [] as Array<string | undefined> }));
vi.mock("../lib/definition.js", () => ({
  thisAgent: async (sessionId: string | undefined) => {
    definition.reads.push(sessionId);
    if (definition.fail) throw new Error("definition invalid");
    return { loaded: { definition: { model: definition.model }, source: "service" }, usedFallback: false };
  },
}));

type Selection = { model: { modelId?: string } };
const selectorOf = (model: unknown) => Reflect.get(model as object, Symbol.for("eve.dynamic")) as (ctx: unknown) => Promise<Selection>;
const context = (id: string, turnId: string, line: number, current: unknown, initiator: unknown) => ({
  session: { id, auth: { current, initiator } },
  turn: { id: turnId, status: "running", input: [] },
  view: { line },
});
const slack = { authenticator: "slack-webhook", principalId: "slack:T0EXAMPLE:U0EXAMPLE", principalType: "user",
  attributes: { author_type: "user", channel_id: "D0EXAMPLE", user_id: "U0EXAMPLE" } };
const app = { attributes: {}, authenticator: "app", principalId: "eve:app", principalType: "runtime" };
const web = { authenticator: "lares-console", attributes: { lares_member_id: "member-1" } };

describe("a model change reaching a running conversation, as the chief of staff wires it", () => {
  let select: (ctx: unknown) => Promise<Selection>;
  beforeEach(async () => {
    sessionState.clear();
    definition.model = "model-before-the-edit"; definition.fail = false; definition.reads = [];
    vi.stubEnv("LARES_MODEL_PURPOSE_RUNTIME_SOCKET", "/run/lares/model-purpose/model-purpose.sock");
    vi.stubEnv("LARES_AGENT_NAME", "example-agent");
    vi.stubEnv("LARES_AGENT_INCARNATION", "123e4567-e89b-42d3-a456-426614174000");
    vi.stubEnv("LARES_SLACK_PRINCIPAL", "U0EXAMPLE");
    vi.stubEnv("LARES_SLACK_CLAIM_REVISION", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    delete process.env["AGENT_MODEL"];
    vi.resetModules();
    select = selectorOf((await import("../agent/agent.js")).default.model);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const modelOn = async (id: string, turnId: string, line: number, current: unknown, initiator: unknown) =>
    (await select(context(id, turnId, line, current, initiator))).model.modelId;

  it("a Slack conversation and a schedule-started one switch at their next turn, not mid-turn", async () => {
    for (const [name, current] of [["slack", slack], ["schedule", app]] as const) {
      sessionState.clear(); definition.model = "model-before-the-edit";
      expect(await modelOn(name, "turn_0", 1, current, current)).toBe("model-before-the-edit");
      definition.model = "model-after-the-edit";
      expect(await modelOn(name, "turn_0", 4, current, current)).toBe("model-before-the-edit");
      expect(await modelOn(name, "turn_1", 8, current, current)).toBe("model-after-the-edit");
    }
  });

  it("a web chat conversation keeps its first model after the definition changes, and never re-reads", async () => {
    expect(await modelOn("web", "turn_0", 1, web, null)).toBe("model-before-the-edit");
    const readsAfterFirst = definition.reads.length;
    definition.model = "model-after-the-edit";
    expect(await modelOn("web", "turn_1", 8, web, null)).toBe("model-before-the-edit");
    expect(await modelOn("web", "turn_2", 12, web, null)).toBe("model-before-the-edit");
    expect(definition.reads.length).toBe(readsAfterFirst);
  });
});
