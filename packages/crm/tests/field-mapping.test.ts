import { describe, expect, it } from "vitest";
import { OUTREACH_STATES, fieldMapping, startingFieldMapping } from "../src/field-mapping.js";

describe("the CRM field mapping in force", () => {
  it("uses the starting values while nothing is saved, and the old org number setting first", () => {
    expect(fieldMapping({})).toMatchObject({ orgNumber: "orgNumber", doNotContact: "doNotContact", doNotContactReason: "doNotContactReason", outreachState: { field: "commState" } });
    expect(fieldMapping({ TWENTY_ORG_NUMBER_FIELD: " registry " }).orgNumber).toBe("registry");
    expect(Object.keys(startingFieldMapping({}).outreachState!.values)).toEqual([...OUTREACH_STATES]);
  });
  it("a saved choice is the whole truth: what it leaves out is off", () => {
    expect(fieldMapping({ CRM_FIELD_MAP: JSON.stringify({ orgNumber: "x" }), TWENTY_ORG_NUMBER_FIELD: "y" })).toEqual({ orgNumber: "x" });
    expect(fieldMapping({ CRM_FIELD_MAP: "{}" })).toEqual({});
  });
  it("a saved choice that cannot be read turns every feature off instead of guessing", () => {
    expect(fieldMapping({ CRM_FIELD_MAP: "{not json" })).toEqual({});
    expect(fieldMapping({ CRM_FIELD_MAP: JSON.stringify({ outreachState: { field: "s", values: { MADE_UP: "x" } } }) })).toEqual({});
  });
});
