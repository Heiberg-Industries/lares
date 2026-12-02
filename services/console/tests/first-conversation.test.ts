import { expect, it } from "vitest";
import { afterCreationPath, creationNotices, firstChatPath } from "../lib/first-conversation";

it("sends a healthy new agent straight to its first conversation", () => {
  expect(firstChatPath("my-helper", "saved")).toBe("/chat/my-helper?created=1");
  expect(creationNotices({ created: "1" })).toEqual({
    ready: "Agent created and healthy. Send its first message below.",
    backup: null,
  });
});

it("keeps an optional backup failure visible without blocking the healthy local chat", () => {
  expect(firstChatPath("my-helper", "failed")).toBe("/chat/my-helper?created=1&backup=failed");
  expect(creationNotices({ created: "1", backup: "failed" })).toEqual({
    ready: "Agent created and healthy. Send its first message below.",
    backup: "The agent's definition is saved, but the optional Git copy of its definition did not complete. This is not about backing up the server or your data. You can chat now; check backup status separately.",
  });
});

it("reports an intentionally disabled Git backup accurately", () => {
  expect(firstChatPath("my-helper", "disabled")).toBe("/chat/my-helper?created=1&backup=disabled");
  expect(creationNotices({ created: "1", backup: "disabled" }).backup).toMatch(/not enabled.*separate from backing up the server/);
});

it("sends a new agent held for budget activation to its page, not to a chat it does not have yet", () => {
  expect(afterCreationPath("my-helper", "saved", "Native budget activation required")).toBe("/settings/personality/my-helper");
  expect(afterCreationPath("my-helper", "saved", null)).toBe("/chat/my-helper?created=1");
});
