// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { AgentDefinition } from "@lares/agent-kit/definition";
import {
  SaveEndsConversations,
  SAVE_ENDS_CONVERSATIONS,
  SAVE_KEEPS_CONVERSATIONS,
} from "../components/SaveEndsConversations";

afterEach(cleanup);

const saved = {
  name: "chief",
  display: "Chief",
  description: "Keeps the day in order",
  model: "standard",
  grants: [{ capability: "calendar", scope: "read" }],
  schedules: { brief: { on: true } },
} as unknown as AgentDefinition;

const edit = (change: Record<string, unknown>) => ({ ...saved, ...change }) as unknown as AgentDefinition;

function shows(unsaved: AgentDefinition, running: boolean | null | undefined = true) {
  render(<SaveEndsConversations running={running} saved={saved} unsaved={unsaved} />);
}

describe("SaveEndsConversations", () => {
  it("says open chats keep going for a talk-only change", () => {
    shows(edit({ display: "Ada", description: "Different", schedules: { brief: { on: false } } }));
    expect(screen.getByText(SAVE_KEEPS_CONVERSATIONS)).toBeTruthy();
    expect(screen.queryByText(SAVE_ENDS_CONVERSATIONS)).toBeNull();
  });

  it("says saving ends open chats for a change to what the agent may use", () => {
    shows(edit({ grants: [{ capability: "calendar", scope: "write" }] }));
    expect(screen.getByText(SAVE_ENDS_CONVERSATIONS)).toBeTruthy();
    expect(screen.queryByText(SAVE_KEEPS_CONVERSATIONS)).toBeNull();
  });

  it("goes back to the keep-going line when the value is switched back to the saved one", () => {
    const { rerender } = render(
      <SaveEndsConversations running saved={saved} unsaved={edit({ model: "premium" })} />,
    );
    expect(screen.getByText(SAVE_ENDS_CONVERSATIONS)).toBeTruthy();
    rerender(<SaveEndsConversations running saved={saved} unsaved={edit({ model: "standard" })} />);
    expect(screen.getByText(SAVE_KEEPS_CONVERSATIONS)).toBeTruthy();
    expect(screen.queryByText(SAVE_ENDS_CONVERSATIONS)).toBeNull();
  });

  it("shows nothing for an agent that is not running", () => {
    shows(edit({ model: "premium" }), false);
    shows(edit({ model: "premium" }), null);
    expect(screen.queryByText(SAVE_ENDS_CONVERSATIONS)).toBeNull();
    expect(screen.queryByText(SAVE_KEEPS_CONVERSATIONS)).toBeNull();
  });

  it("takes a plain answer for pages that already know it", () => {
    render(<SaveEndsConversations running ends />);
    expect(screen.getByText(SAVE_ENDS_CONVERSATIONS)).toBeTruthy();
  });
});
