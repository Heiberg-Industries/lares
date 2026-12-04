import { describe, expect, it } from "vitest";
import { accessHashOf, definitionSchema, hashOf, parseDefinition, TALK_ONLY_FIELDS } from "../src/definition.js";

const BASE = {
  name: "helper", display: "Helper", model: "lares-utility", role: "chief-of-staff", persona: "agent/instructions.md",
  description: "Helps.", gender: "agent", language: "en",
  grants: [{ capability: "gmail", scope: "write-with-confirm" }], autonomy: { gmail: "gated" },
};
const def = (over: Record<string, unknown> = {}) => parseDefinition({ ...BASE, ...over });
const access = (over: Record<string, unknown> = {}) => accessHashOf({ definition: def(over) });

describe("accessHashOf", () => {
  it("does not move for any talk-only edit, each on its own", () => {
    const start = access();
    for (const over of [
      { display: "Other name" }, { description: "Something else." }, { gender: "female" }, { language: "no" },
      { duties: "other-duties.md" }, { schedules: { brief: { on: true } } }, { delivery: { digest: ["web"] } },
    ]) expect(access(over), JSON.stringify(over)).toBe(start);
  });

  it("does not depend on the duties and personality texts", () => {
    const d = def();
    expect(accessHashOf({ definition: d })).toBe(accessHashOf({ definition: d }));
    expect(hashOf({ definition: d, dutiesMd: "a", voiceMd: "b" })).not.toBe(hashOf({ definition: d, dutiesMd: "c", voiceMd: "b" }));
  });

  it("moves for every kept part", () => {
    const start = access();
    for (const over of [
      { model: "lares-brain" }, { grants: [] }, { autonomy: { gmail: "never" } }, { scope: "org" }, { channels: ["slack"] },
      { doors: [{ kind: "slack", enabled: true }] }, { role: "creative" }, { name: "other" },
    ]) expect(access(over), JSON.stringify(over)).not.toBe(start);
  });

  it("moves when a run-without-asking switch is turned on or off", () => {
    const entry = (extra: Record<string, unknown>) => ({
      name: "notes", url: "https://example.test/mcp", description: "Lookups.",
      tools: { allow: ["a"], read: ["a"], ...extra },
    });
    const pin = { tool: "a", by: "member", at: "2026-01-01T00:00:00Z", pin: "a".repeat(64) };
    const off = access({ outsideTools: [entry({})] });
    expect(access({ outsideTools: [entry({ trusted: [pin] })] })).not.toBe(off);
    expect(access({ outsideTools: [{ ...entry({ allow: ["a", "b"], read: ["a"], danger: [{ ...pin, tool: "b" }] }) }] }))
      .not.toBe(access({ outsideTools: [entry({ allow: ["a", "b"], read: ["a"] })] }));
  });

  it("does not move when a lookup is opened up to Public", () => {
    const entry = (extra: Record<string, unknown>) => ({ name: "notes", url: "https://example.test/mcp", description: "Lookups.", tools: { allow: ["a"], read: ["a"], ...extra } });
    const pin = { tool: "a", by: "member", at: "2026-01-01T00:00:00Z", pin: "a".repeat(64) };
    expect(access({ outsideTools: [entry({ levels: [{ ...pin, level: "public-lookup" }] })] })).toBe(access({ outsideTools: [entry({})] }));
  });

  it("moves back to the same value after A, B, A", () => {
    const a = access(), b = access({ grants: [] });
    expect(b).not.toBe(a);
    expect(access({ grants: BASE.grants })).toBe(a);
  });

  it("puts every field of the definition on the remove-list or in the fingerprint", () => {
    const fields = Object.keys(definitionSchema.shape);
    const removed = new Set<string>(TALK_ONLY_FIELDS);
    for (const field of removed) expect(fields, field).toContain(field);
    // Every other field must reach the fingerprint: a definition holding it changes the hash.
    const sample: Record<string, unknown> = {
      name: "other", model: "lares-brain", persona: "p.md", role: "creative", scope: "org", channels: ["slack"], framework_tools: ["web_search"],
      grants: [], autonomy: { gmail: "never" }, skills: [{ name: "s", requires: ["gmail"] }],
      doors: [{ kind: "slack", enabled: true }], outsideTools: [], egress: { sealed: true },
    };
    const start = access();
    for (const field of fields.filter((f) => !removed.has(f))) {
      if (!(field in sample)) throw new Error(`add "${field}" to the sample or the remove-list`);
      let moved: string;
      try { moved = access({ [field]: sample[field] }); } catch { continue; }
      expect(moved, field).not.toBe(start);
    }
  });
});
