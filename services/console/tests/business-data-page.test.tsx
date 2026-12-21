vi.mock("../lib/auth", () => ({ requirePage: async () => ({ id: "owner-1" }) }));
import { it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentSettingView } from "../lib/agent-settings";

// The page's own read is mocked, everything else is real, so this renders the markup an owner sees.
const { getAgentSettingsView } = vi.hoisted(() => ({ getAgentSettingsView: vi.fn() }));
vi.mock("../lib/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("../lib/agent-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agent-settings")>();
  return { ...actual, getAgentSettingsView };
});

const setting = (key: string, label: string, section = "CRM"): AgentSettingView =>
  ({ key, section, label, description: "", value: null, from: "none", agentCount: 1 });

it("leaves out the CRM field choices that are made on the CRM's own page", async () => {
  getAgentSettingsView.mockResolvedValue({
    canChange: true,
    settings: [
      setting("TWENTY_ORG_NUMBER_FIELD", "Organisation number field"),
      setting("CRM_TRACKS", "CRM tracks"),
      setting("CRM_KIND", "Which CRM"),
    ],
  });
  const { default: Page } = await import("../app/settings/business-data-and-crm/page");
  const html = renderToStaticMarkup(await Page());
  expect(html).toContain("Which CRM");
  expect(html).not.toContain("Organisation number field");
  expect(html).not.toContain("CRM tracks");
});
