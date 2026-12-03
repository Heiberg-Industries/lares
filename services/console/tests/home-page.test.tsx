// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const agents = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../lib/auth", () => ({
  requirePage: async () => ({ id: "m1" }),
  actingAddress: async () => ({ id: "m1" }),
}));
vi.mock("../lib/console-overview", () => ({ getFleetSnapshot: async () => ({ workflows: { available: true, value: [] } }) }));
vi.mock("../lib/agents", () => ({ listPrivateChatAgents: agents.chat, listAgents: async () => [] }));
vi.mock("../lib/waiting", () => ({
  listWaiting: async () => ({ items: [], unreadable: [{ agent: "ada", kind: "timeout" }] }),
}));
vi.mock("../lib/waiting-deps", () => ({ waitingDeps: {} }));
import HomePage from "../app/page";
afterEach(cleanup);

describe("Home page on the server", () => {
  it("renders without calling into a client module, and names an unreadable agent", async () => {
    agents.chat.mockResolvedValue([{ name: "ada", displayName: "Ada", role: "Chief of Staff" }]);
    render(await HomePage());
    expect(screen.getByText(/Could not read what ada is waiting on/)).toBeTruthy();
    expect(screen.queryByText("Nothing is waiting for you.")).toBeNull();
  });

  it("says the agent could not be loaded when the read fails, not that none exists", async () => {
    agents.chat.mockRejectedValue(new Error("db down"));
    render(await HomePage());
    expect(screen.getByText(/Your agent could not be loaded/)).toBeTruthy();
    expect(screen.queryByText(/No agent is available/)).toBeNull();
  });
});
