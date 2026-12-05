// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ set: vi.fn(), keeper: vi.fn() }));
vi.mock("../app/actions/outside-rooms", () => ({ setOthersMayAsk: mocks.set }));
vi.mock("../lib/keeper-client", () => ({ keeper: mocks.keeper }));

import { SlackChannels } from "../components/SlackChannels";
import { channelsFor } from "../lib/outside-rooms-view";

const row = { agent: "agent-one", room: "C0123", name: "ops", lastUsed: "2026-12-01T09:30:00.000Z", othersMayAsk: true, openInSlack: "https://slack.com/app_redirect?channel=C0123" };

describe("Slack channels", () => {
  beforeEach(() => { mocks.set.mockReset(); mocks.keeper.mockReset(); });
  afterEach(cleanup);

  it("lists each channel with its last use, an open-in-Slack link and the switch", () => {
    render(<SlackChannels agents={{ "agent-one": "Agent One" }} rows={[row]} />);
    expect(screen.getByText("ops")).toBeTruthy();
    expect(screen.getByText(/last used 2026-12-01 09:30 UTC/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Slack" }).getAttribute("href")).toBe(row.openInSlack);
    expect(screen.getByRole("switch", { name: "Others may ask here in ops" }).getAttribute("aria-checked")).toBe("true");
  });

  it("changes the switch through the action, and shows the reason when it is refused", async () => {
    mocks.set.mockResolvedValueOnce({ ok: false, message: "Only the installation's owner can manage rooms." }).mockResolvedValueOnce({ ok: true, othersMayAsk: false });
    render(<SlackChannels agents={{}} rows={[row]} />);
    const sw = screen.getByRole("switch", { name: "Others may ask here in ops" });
    fireEvent.click(sw);
    await waitFor(() => expect(screen.getByText("Only the installation's owner can manage rooms.")).toBeTruthy());
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
    expect(mocks.set).toHaveBeenLastCalledWith({ agent: "agent-one", room: "C0123", othersMayAsk: false });
  });

  it("says when the channels could not be read, and when there are none", () => {
    const { unmount } = render(<SlackChannels agents={{}} rows={null} />);
    expect(screen.getByText(/could not be read/)).toBeTruthy();
    unmount();
    render(<SlackChannels agents={{}} rows={[]} />);
    expect(screen.getByText(/not been mentioned in a channel yet/)).toBeTruthy();
  });

  it("reads only the Slack rooms from the keeper, and null when it cannot", async () => {
    mocks.keeper.mockResolvedValueOnce({ rooms: [
      { door: "slack", room_id: "C0123", display_name: "ops", last_seen_at: "2026-12-01T09:30:00.000Z", others_may_ask: false },
      { door: "telegram", room_id: "-100", display_name: null, last_seen_at: "2026-12-01T09:30:00.000Z", others_may_ask: true },
    ] });
    const got = await channelsFor("agent-one", "slack", "t", "a");
    expect(got).toEqual([{ agent: "agent-one", room: "C0123", name: "ops", lastUsed: "2026-12-01T09:30:00.000Z", othersMayAsk: false, openInSlack: "https://slack.com/app_redirect?channel=C0123" }]);
    mocks.keeper.mockRejectedValueOnce(new Error("down"));
    expect(await channelsFor("agent-one", "slack", "t", "a")).toBeNull();
  });
});
