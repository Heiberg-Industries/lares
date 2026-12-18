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

describe("reading Twenty's objects answer", () => {
  it("reads fields from each object's own fields array, with select options", async () => {
    const { fieldsFromObjects } = await import("../src/twenty/fields.js");
    const fields = fieldsFromObjects([
      { nameSingular: "person", fields: [{ name: "state", label: "State", type: "SELECT", options: [{ id: "1", value: "NEW", label: "New", position: 0, color: "blue" }] }] },
      { nameSingular: "company", fields: [{ name: "vat", label: "VAT", type: "TEXT" }] },
      { nameSingular: "note", fields: [{ name: "x", label: "X", type: "TEXT" }] },
    ]);
    expect(fields).toEqual([
      { object: "person", name: "state", label: "State", kind: "SELECT", options: [{ value: "NEW", label: "New" }] },
      { object: "company", name: "vat", label: "VAT", kind: "TEXT" },
    ]);
  });
  it("reads nothing from the old fields-array shape", async () => {
    const { fieldsFromObjects } = await import("../src/twenty/fields.js");
    expect(fieldsFromObjects({ fields: [{ name: "a", objectMetadata: { nameSingular: "person" } }] })).toEqual([]);
  });
});
