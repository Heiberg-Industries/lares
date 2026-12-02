import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("../lib/auth", () => ({
  requirePage: async () => ({ id: "m1", level: "owner" }),
  mayUse: () => true,
}));
vi.mock("../lib/console-overview", () => ({
  getFleetSnapshot: async () => ({ agents: { available: true, value: [{ name: "assistant" }] } }),
}));
vi.mock("../components/AgentsList", () => ({ AgentsList: () => null }));

import PersonalityPage from "../app/settings/personality/page";

describe("Personality with one agent", () => {
  beforeEach(() => mocks.redirect.mockClear());

  it("opens that agent's edit page", async () => {
    await PersonalityPage({});
    expect(mocks.redirect).toHaveBeenCalledWith("/settings/personality/assistant/edit");
  });

  it("still shows the list, where Create agent lives, when asked with ?list=1", async () => {
    await PersonalityPage({ searchParams: Promise.resolve({ list: "1" }) });
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});
