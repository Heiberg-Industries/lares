import { describe, expect, it } from "vitest";
import { missingShown, splitForReplacement, vanished } from "../lib/outside-levels-plan";

const tool = (description: string) => ({ name: "look", level: { level: "public-lookup" }, accepted: { name: "look", description, readOnly: true } }) as never;

describe("splitForReplacement", () => {
  it("folds a tool only when it is unchanged for every selected agent", () => {
    const seen = [{ name: "look", description: "same", readOnly: true }];
    expect(splitForReplacement([[tool("same")], [tool("same")]], seen)).toEqual({ unchanged: ["look"], asks: [] });
    expect(splitForReplacement([[tool("same")], [tool("older")]], seen)).toEqual({ unchanged: [], asks: ["look"] });
  });
  it("asks about a tool no selected agent uses yet", () => {
    expect(splitForReplacement([[]], [{ name: "look" }])).toEqual({ unchanged: [], asks: ["look"] });
  });
});

describe("missingShown", () => {
  it("refuses the save when the server dropped a tool that was shown but not ticked", () => {
    const gone = missingShown([{ name: "a" }, { name: "b" }], [{ name: "a" }]);
    expect(gone).toEqual(["b"]);
    const refusal = vanished(gone);
    expect(refusal.ok).toBe(false);
    expect(refusal.retryable).toBe(false);
    expect(refusal.message).toContain("Review again");
  });
  it("is quiet when every shown tool, ticked or not, still exists", () => {
    expect(missingShown([{ name: "a" }, { name: "b" }], [{ name: "b" }, { name: "a" }, { name: "c" }])).toEqual([]);
  });
});
