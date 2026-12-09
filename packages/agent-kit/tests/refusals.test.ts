import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REFUSALS, loggableRefusalCode, refusalFor, refusalSentence } from "../src/refusals.js";

describe("the one refusal list", () => {
  it("gives every entry a log line, a sentence for the person and an owner field", () => {
    for (const e of REFUSALS) {
      expect(e.log.length, e.code).toBeGreaterThan(0);
      expect(e.person.length, e.code).toBeGreaterThan(0);
      expect(typeof e.owner, e.code).toBe("string");
    }
    expect(new Set(REFUSALS.map((e) => e.code)).size).toBe(REFUSALS.length);
  });

  it("has an entry for every refusal code the custody code can raise", () => {
    const source = readFileSync(new URL("../../../services/keeper/lib/outside-custody.ts", import.meta.url), "utf8");
    const codes = new Set([...source.matchAll(/requestDenied\(["']([a-z0-9-]+(?:\.[a-z0-9-]+)?)["']/g)].map((m) => m[1]!));
    expect(codes.size).toBeGreaterThan(50);
    expect([...codes].filter((c) => refusalFor(c) === undefined)).toEqual([]);
  });

  it("knows exact codes before families, and nothing it was not given", () => {
    expect(refusalFor("exchange.12")?.code).toBe("exchange.12");
    expect(refusalFor("exchange.3")?.code).toBe("exchange.*");
    expect(refusalFor("made-up.1")).toBeUndefined();
    expect(refusalFor("exchange.")).toBeUndefined();
    expect(refusalFor(undefined)).toBeUndefined();
    expect(loggableRefusalCode("/etc/passwd: no such file")).toBeUndefined();
    expect(refusalSentence("made-up.1")).toMatch(/nothing was sent|before anything was sent/);
  });
});
