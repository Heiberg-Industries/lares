import { describe, expect, it } from "vitest";
import { CATALOGUE } from "../catalogue/index.js";
import { withoutCrmTools } from "../lib/crm-tools.js";
import { connectionsMarkdown, readConnections, sharedRoomContactsLine } from "../lib/connections.js";

const names = ["crm_lookup", "crm_note", "crm_get_person", "gmail_read", "set_language"];

describe("CRM tools follow the connection", () => {
  it("are not offered when no CRM is connected, and everything else is", () => {
    expect(withoutCrmTools(names, CATALOGUE, false)).toEqual(["gmail_read", "set_language"]);
  });
  it("are all offered when a CRM is connected", () => {
    expect(withoutCrmTools(names, CATALOGUE, true)).toEqual(names);
  });
});

describe("the connections text with no CRM", () => {
  const probes = (env: NodeJS.ProcessEnv, exists: boolean) => ({ google: async () => true as const, env, fileExists: () => exists, slackUsers: () => [] });
  it("says plainly that no CRM is connected", async () => {
    const state = await readConnections(probes({}, false));
    expect(state.crm).toBe(false);
    const text = connectionsMarkdown(state);
    expect(text).toContain("no CRM is connected");
    expect(text).not.toMatch(/not readable/i);
  });
  it("adds nothing about it when a CRM is connected", async () => {
    const state = await readConnections(probes({ CRM_KIND: "twenty", CRM_BASE_URL: "https://crm.example.test" }, true));
    expect(state.crm).toBe(true);
    expect(connectionsMarkdown(state)).not.toContain("no CRM is connected");
  });
  it("tells a shared room it is not connected", () => {
    expect(sharedRoomContactsLine({ env: {}, fileExists: () => false })).toContain("is not connected");
  });
});
