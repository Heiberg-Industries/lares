import { describe, expect, it } from "vitest";
import { splitForReplacement } from "../lib/outside-levels-plan";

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
