import { describe, it, expect, vi, beforeEach } from "vitest";
import { DELIVERY_KIND_LIST } from "../lib/delivery";

const mocks = vi.hoisted(() => ({ keeper: vi.fn(), inputs: vi.fn() }));

vi.mock("../lib/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("../lib/auth", () => ({ actingAddress: vi.fn(async () => "owner@owner.example") }));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => ({ get: () => ({ value: "c" }) })) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../lib/keeper-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/keeper-client")>()),
  keeper: mocks.keeper,
}));
vi.mock("../lib/delivery-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/delivery-check")>()),
  loadConflictInputs: mocks.inputs,
}));

import { setDoorEnabled } from "../app/actions/definition";

// A new chief of staff: nothing connected yet, every kind going to web chat only.
const stored = (extra: Record<string, unknown> = {}) => ({
  definition: JSON.stringify({
    ...extra,
    role: "chief-of-staff", doors: [], channels: [],
    delivery: Object.fromEntries(DELIVERY_KIND_LIST.map((k) => [k, ["web"]])),
  }),
  duties: "", voice: "",
});
const data = (hours: Record<string, number[]>) => ({
  facts: [], hours, knownDoors: ["telegram:123", "web:inbox"],
  // Quiet hours were set for web chat alone, before any chat app was connected.
  rows: [{ agent: "*", door: "telegram:123", quietStart: "21:00", quietEnd: "07:00" }],
});
const saved = () => mocks.keeper.mock.calls.some((c) => c[0] === "definition.save");

beforeEach(() => {
  mocks.keeper.mockReset();
  mocks.inputs.mockReset();
  mocks.keeper.mockImplementation(async (a: string) => (a === "definition.get" ? stored() : { hash: "h" }));
});

describe("switching a chat door on runs the quiet-hours check that saving Where messages go runs", () => {
  it("refuses a door that would move a brief into its quiet hours, and saves nothing", async () => {
    mocks.inputs.mockResolvedValue(data({ "morning-brief": [6] }));
    const r = await setDoorEnabled("example", "telegram", true);
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining("Morning brief is set for 06:00"), outcomeMayBeUnknown: false } });
    expect(saved()).toBe(false);
  });

  it("saves the door when the brief hour is outside quiet hours", async () => {
    mocks.inputs.mockResolvedValue(data({ "morning-brief": [8] }));
    expect(await setDoorEnabled("example", "telegram", true)).toMatchObject({ ok: true });
    expect(saved()).toBe(true);
  });

  it("ignores a brief that is switched off in the definition", async () => {
    mocks.keeper.mockImplementation(async (a: string) => (a === "definition.get" ? stored({ schedules: { "morning-brief": { on: false } } }) : { hash: "h" }));
    mocks.inputs.mockResolvedValue(data({ "morning-brief": [6] }));
    expect(await setDoorEnabled("example", "telegram", true)).toMatchObject({ ok: true });
    expect(saved()).toBe(true);
  });

  it("still refuses when the clashing brief is switched on", async () => {
    mocks.keeper.mockImplementation(async (a: string) => (a === "definition.get" ? stored({ schedules: { "morning-brief": { on: true } } }) : { hash: "h" }));
    mocks.inputs.mockResolvedValue(data({ "morning-brief": [6] }));
    expect(await setDoorEnabled("example", "telegram", true)).toMatchObject({ ok: false });
  });

  it("still refuses when the definition has a schedules map but does not mention the clashing brief", async () => {
    mocks.keeper.mockImplementation(async (a: string) => (a === "definition.get" ? stored({ schedules: { "evening-brief": { on: true } } }) : { hash: "h" }));
    mocks.inputs.mockResolvedValue(data({ "morning-brief": [6] }));
    expect(await setDoorEnabled("example", "telegram", true)).toMatchObject({ ok: false });
  });

  it("saves anyway when the check cannot read what it needs", async () => {
    mocks.inputs.mockResolvedValue(null);
    expect(await setDoorEnabled("example", "telegram", true)).toMatchObject({ ok: true });
  });
});
