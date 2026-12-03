import { describe, it, expect, vi } from "vitest";
import { briefBlock, tellOwnerOnce, briefNoticeItemKey, BRIEF_CHECK_TIMEOUT_MS } from "../lib/brief-notice.js";
import { briefNominalTime, briefSlotIn } from "../lib/recurrence.js";

vi.mock("../lib/delivery-send.js", () => ({ sendText: vi.fn(async () => undefined) }));
import { sendText } from "../lib/delivery-send.js";

const alone = () => Promise.resolve(true);
const shared = () => Promise.resolve(false);
const google = () => Promise.resolve("connected" as const);
const noGoogle = () => Promise.resolve("none" as const);
const unknownGoogle = () => Promise.resolve("unknown" as const);

describe("what stops a scheduled brief", () => {
  it("is nothing for an agent that is the owner's alone with Google connected", async () => {
    expect(await briefBlock({ ownerAlone: alone, googleStatus: google })).toBeNull();
  });

  it("says a shared agent's brief is refused, and why", async () => {
    const b = await briefBlock({ ownerAlone: shared, googleStatus: google });
    expect(b?.key).toBe("shared-agent");
    expect(b?.text).toMatch(/did not go out/);
    expect(b?.text).toMatch(/shared with someone else/);
  });

  it("says no brief goes out without Google, and why", async () => {
    const b = await briefBlock({ ownerAlone: alone, googleStatus: noGoogle });
    expect(b?.key).toBe("no-google");
    expect(b?.text).toMatch(/No Google account is connected/);
  });

  it("names the shared agent first, because connecting Google does not fix it", async () => {
    expect((await briefBlock({ ownerAlone: shared, googleStatus: noGoogle }))?.key).toBe("shared-agent");
  });

  it("does not block when Google is only unavailable right now (stale or slow connection)", async () => {
    expect(await briefBlock({ ownerAlone: alone, googleStatus: unknownGoogle })).toBeNull();
  });

  it("never silences a brief because a check itself failed", async () => {
    const boom = () => Promise.reject(new Error("db down"));
    expect(await briefBlock({ ownerAlone: boom, googleStatus: boom })).toBeNull();
  });

  it("does not wait on a check that stalls: it counts as unknown and the brief goes on", async () => {
    vi.useFakeTimers();
    try {
      const stall = () => new Promise<never>(() => undefined);
      const p = briefBlock({ ownerAlone: alone, googleStatus: stall });
      await vi.advanceTimersByTimeAsync(BRIEF_CHECK_TIMEOUT_MS + 1);
      expect(await p).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("telling the owner once", () => {
  it("sends the text through the gate under a fixed key per reason", async () => {
    const gate = vi.fn(async (_i: unknown, send: () => Promise<void>) => { await send(); return { sent: true } as never; });
    const routed = { gate, door: "web", target: "o", inbox: vi.fn() } as never;
    const block = (await briefBlock({ ownerAlone: shared, googleStatus: google }))!;
    await tellOwnerOnce(routed, block, { now: new Date("2026-09-08T06:00:00Z"), tz: "UTC" }, "morning-brief");
    expect(gate.mock.calls[0]![0]).toMatchObject({ cls: "scheduled", itemKey: briefNoticeItemKey("shared-agent") });
    expect(sendText).toHaveBeenCalledWith(routed, block.text, expect.objectContaining({ itemKey: "brief-notice/shared-agent" }));
  });

  it("gates the notice at the brief's nominal minute, not the late tick", async () => {
    const gate = vi.fn(async () => ({ sent: true }) as never);
    const block = (await briefBlock({ ownerAlone: alone, googleStatus: noGoogle }))!;
    await tellOwnerOnce({ gate, door: "web", target: "o", inbox: vi.fn() } as never, block, { now: new Date("2026-09-08T06:20:30Z"), tz: "UTC" }, "morning-brief");
    expect((gate.mock.calls[0] as unknown[])[0]).toMatchObject({ now: new Date("2026-09-08T06:00:00Z") });
  });

  it("does not throw when the send fails", async () => {
    const gate = vi.fn(async () => { throw new Error("door down"); });
    const block = (await briefBlock({ ownerAlone: alone, googleStatus: noGoogle }))!;
    const r = await tellOwnerOnce({ gate, door: "web", target: "o", inbox: vi.fn() } as never, block, { now: new Date(), tz: "UTC" }, "evening-brief");
    expect(r).toBeNull();
  });
});

describe("a brief survives a missed minute", () => {
  it("is still due ten minutes after its minute, and not an hour later", () => {
    expect(briefSlotIn(new Date("2026-09-08T08:10:00Z"), "UTC", 8)).toBe("2026-09-08T8");
    expect(briefSlotIn(new Date("2026-09-08T09:00:00Z"), "UTC", 8)).toBeNull();
  });

  it("is gated at its nominal minute, so a late tick cannot slip out of quiet hours", () => {
    expect(briefNominalTime(new Date("2026-09-08T08:10:42.500Z"), "UTC").toISOString()).toBe("2026-09-08T08:00:00.000Z");
    expect(briefNominalTime(new Date("2026-09-08T08:00:00Z"), "UTC").toISOString()).toBe("2026-09-08T08:00:00.000Z");
  });
});
