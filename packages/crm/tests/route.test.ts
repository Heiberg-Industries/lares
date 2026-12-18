import { describe, it, expect, vi, beforeEach } from "vitest";

const get = vi.fn();
vi.mock("../src/twenty/client.js", () => ({ twentyGet: (path: string) => get(path) }));

const { listOpportunitiesForPerson } = await import("../src/twenty/route.js");

const deals = { data: { opportunities: [
  { id: "d1", name: "First", stage: "MEETING", brand: "OLD", segment: "ONE" },
  { id: "d2", name: "Second", stage: "WON", brand: "OLD" },
] } };

describe("listOpportunitiesForPerson", () => {
  beforeEach(() => { get.mockReset(); get.mockResolvedValue(deals); });

  it("reads each deal's pipeline from the field the owner chose, not a fixed one", async () => {
    const env = { CRM_FIELD_MAP: JSON.stringify({ pipelines: { field: "segment", tracks: {} } }) };
    const out = await listOpportunitiesForPerson("p1", 50, env);
    expect(out).toEqual([
      { id: "d1", name: "First", stage: "MEETING", brand: "ONE" },
      { id: "d2", name: "Second", stage: "WON", brand: "" },
    ]);
    expect(get).toHaveBeenCalledWith("/opportunities?filter=pointOfContactId[eq]:p1&limit=50");
  });

  it("uses the starting pipeline field while no choices are saved", async () => {
    const out = await listOpportunitiesForPerson("p1", 50, {});
    expect(out.map((d) => d.brand)).toEqual(["OLD", "OLD"]);
  });

  it("gives no pipeline when none is chosen, or when the stage is chosen", async () => {
    expect((await listOpportunitiesForPerson("p1", 50, { CRM_FIELD_MAP: "{}" })).map((d) => d.brand)).toEqual(["", ""]);
    const stage = { CRM_FIELD_MAP: JSON.stringify({ pipelines: { field: "stage", tracks: {} } }) };
    expect((await listOpportunitiesForPerson("p1", 50, stage)).map((d) => d.brand)).toEqual(["", ""]);
  });
});
