// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const agents = vi.hoisted(() => ({ chat: vi.fn(), list: vi.fn(), get: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../lib/auth", () => ({
  requirePage: async () => ({ id: "m1" }),
  actingAddress: async () => "m1@example.test",
  mayUse: () => true,
}));
vi.mock("../lib/keeper-client", () => ({
  keeper: (action: string, input: unknown) => (action === "definition.list" ? agents.list() : agents.get(input)),
}));
vi.mock("../lib/console-overview", () => ({ getFleetSnapshot: async () => ({ workflows: { available: true, value: [] } }) }));
vi.mock("../lib/agents", () => ({ listPrivateChatAgents: agents.chat, listAgents: async () => [] }));
vi.mock("../lib/waiting", () => ({
  listWaiting: async () => ({ items: [], unreadable: [{ agent: "ada", kind: "timeout" }] }),
}));
vi.mock("../lib/waiting-deps", () => ({ waitingDeps: {} }));
import HomePage from "../app/page";
afterEach(() => { cleanup(); agents.list.mockReset(); agents.get.mockReset(); });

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

  it("says which agent is stopped and names the button, only when no agent can be chatted with", async () => {
    agents.chat.mockResolvedValue([]);
    agents.list.mockResolvedValue([{ name: "ada", status: "valid" }, { name: "old", status: "retired" }]);
    agents.get.mockResolvedValue({ runtime: { pending: false, reason: null, running: false } });
    render(await HomePage());
    expect(screen.getByText(/ada: it has not been started yet/)).toBeTruthy();
    expect(screen.getByText(/Start agent \(applies saved definition\)/)).toBeTruthy();
    expect(screen.queryByText(/old/)).toBeNull();
    expect(screen.queryByText(/No agent is available/)).toBeNull();
  });

  it("says no agent is available only when there is none", async () => {
    agents.chat.mockResolvedValue([]);
    agents.list.mockResolvedValue([{ name: "old", status: "retired" }]);
    render(await HomePage());
    expect(screen.getByText(/No agent is available to chat with yet/)).toBeTruthy();
  });

  it("still loads when an agent's state cannot be read", async () => {
    agents.chat.mockResolvedValue([]);
    agents.list.mockResolvedValue([{ name: "ada", status: "valid" }]);
    agents.get.mockRejectedValue(new Error("down"));
    render(await HomePage());
    expect(screen.getByText(/ada: its state could not be read/)).toBeTruthy();
  });
});
