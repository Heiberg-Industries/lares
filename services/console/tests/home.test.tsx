// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
import { HomeAsk } from "../components/HomeAsk";
import { ComingSoonTiles } from "../components/ComingSoonTiles";
import { agentLine } from "../lib/home-line";
import { chatSessionKey, homeHandoffKey } from "../lib/chat-session";
afterEach(() => { cleanup(); push.mockReset(); window.sessionStorage.clear(); });

const ask = () => render(<HomeAsk name="ada" displayName="Ada" role="Chief of Staff" line="Your Chief of Staff" memberId="m1" />);

describe("Home", () => {
  it("says what the agent is and which other doors it has", () => {
    expect(agentLine("Chief of Staff", [])).toBe("Your Chief of Staff");
    expect(agentLine("Chief of Staff", ["web", "slack"])).toBe("Your Chief of Staff · also on Slack");
    expect(agentLine("Chief of Staff", ["slack", "telegram"])).toBe("Your Chief of Staff · also on Slack and Telegram");
  });

  it("opens Chat on Enter, carrying the message in session storage and not in the address", async () => {
    ask();
    await userEvent.type(screen.getByLabelText("What's on your mind?"), "Plan my week{Enter}");
    expect(push).toHaveBeenCalledWith("/chat/ada");
    expect(window.sessionStorage.getItem(homeHandoffKey(chatSessionKey("m1", "ada")))).toBe("Plan my week");
  });

  it("does nothing for an empty box, and Shift+Enter adds a line", async () => {
    ask();
    const box = screen.getByLabelText("What's on your mind?");
    await userEvent.type(box, "   {Enter}");
    await userEvent.clear(box);
    await userEvent.type(box, "a{Shift>}{Enter}{/Shift}b");
    expect(push).not.toHaveBeenCalled();
    expect((box as HTMLTextAreaElement).value).toBe("a\nb");
  });

  it("shows three greyed tiles that go nowhere", () => {
    render(<ComingSoonTiles />);
    const tiles = screen.getAllByRole("listitem");
    expect(tiles.map((t) => t.textContent)).toEqual([
      "SignalsWhat your agent is watchingComing soon",
      "CostThis monthComing soon",
      "ActivityThis weekComing soon",
    ]);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
