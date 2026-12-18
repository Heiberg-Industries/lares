// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
const m = vi.hoisted(() => ({ rows: vi.fn(), credential: vi.fn(), connectors: vi.fn(), uses: vi.fn(), guard: vi.fn(), gateway: vi.fn(), applied: vi.fn(), status: vi.fn() }));
vi.mock("../app/actions/outside-connect", () => ({ connectApplicationStates: m.applied, connectBindingStatuses: async () => ({ ok: true, value: {} }) }));
vi.mock("../lib/auth", () => ({ requirePage: m.guard, memberAuditAddress: async () => "owner@example.com" }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "synthetic-session" }) }) }));
vi.mock("../lib/connectors", () => ({ connectorStatusFor: m.status }));
vi.mock("../lib/connections", () => ({ getConnectionRows: m.rows }));
vi.mock("../lib/credentials", () => ({ getCredentialView: m.credential }));
vi.mock("../app/actions/outside-connectors", () => ({ listConnectors: m.connectors }));
vi.mock("../lib/outside-connector-view", () => ({ agentUsesByConnector: m.uses }));
vi.mock("../lib/gateway-status", () => ({ getGatewayStatusView: m.gateway }));
vi.mock("next/link", () => ({ default: ({ href, children, ...p }: React.ComponentProps<"a">) => <a href={href} {...p}>{children}</a> }));
import { outsideToolCards, STATUS_TEXT } from "../lib/integrations-grid";
import IntegrationsPage from "../app/settings/connections/page";
import { buildIntegrationCards } from "../lib/integrations-grid";
import type { ConnectionRowDTO } from "../lib/contracts";
import type { GatewayStatusView } from "../lib/gateway-status";

const setUp = (reachability: "reachable" | "not-configured" = "reachable", usage: Record<string, string[]> | null = {}): GatewayStatusView => ({
  kind: "status", usage,
  status: { mode: "managed", endpoint: null, checkedAt: "2026-11-10T10:00:00.000Z", reachability, details: { state: "not-managed" }, purposes: [], providerTested: false },
});

const row = (connectionId: string, over: Partial<ConnectionRowDTO> = {}): ConnectionRowDTO => ({
  connectionId, instanceId: "shared", label: connectionId, custody: "host", status: "unknown", detail: "no recorded use",
  accountsUnavailable: false, usageUnavailable: false, lastUsed: null, usedBy: [], declaredFor: [], accounts: [], ...over,
});
const catalogue = ["microsoft", "google", "twenty", "readability", "gateway", "notion", "slack", "telegram", "karakeep", "signals"];
const rows = (live: string[] = []) => catalogue.map(id => row(id, live.includes(id) ? { status: "live", detail: "in use" } : {}));
beforeEach(() => {
  vi.clearAllMocks(); m.guard.mockResolvedValue({ id: "owner-1" }); m.status.mockResolvedValue({ kind: "status", privateNote: "", connectors: [] });
  m.rows.mockResolvedValue(rows(["gateway", "telegram"])); m.credential.mockResolvedValue({ kind: "unavailable" }); m.connectors.mockResolvedValue({ ok: true, value: [{ id: "c1", slug: "files", displayName: "File server", description: "Reads files." }, { id: "c2", slug: "wiki", displayName: "Wiki", description: "" }] }); m.uses.mockResolvedValue({ files: [{ agent: "assistant" }] }); m.gateway.mockResolvedValue(setUp()); m.applied.mockResolvedValue({ ok: true, value: { assistant: { files: "applied" } } });
});
afterEach(cleanup);

it("makes one card per shared service, none for the personal accounts, with statuses from the connection data", () => {
  const cards = buildIntegrationCards({ rows: rows(["gateway", "telegram"]), credential: { kind: "unavailable" }, gateway: setUp("not-configured") });
  expect(cards.map(c => c.name)).toEqual(["Notion", "Twenty CRM", "Slack (bot)", "Telegram (bot)", "Karakeep", "Readability worker", "Model gateway", "Alerts"]);
  expect(cards.filter(c => c.status === "enabled").map(c => c.id)).toEqual(["telegram"]);
  expect(cards.find(c => c.id === "twenty")!.href).toBe("/settings/connections/twenty");
});

it("counts an applied Notion key as connected, a grant alone as Allowed, and an unreadable status as unavailable", () => {
  const applied = { kind: "status", status: { state: "applied" } } as never;
  const base = rows();
  base.find(r => r.connectionId === "slack")!.usedBy = ["assistant"];
  base.find(r => r.connectionId === "karakeep")!.status = "unavailable";
  const cards = buildIntegrationCards({ rows: base, credential: applied, gateway: setUp("not-configured") });
  const status = (id: string) => cards.find(c => c.id === id)!.status;
  expect([status("notion"), status("slack"), status("karakeep"), status("twenty")]).toEqual(["enabled", "allowed", "unavailable", "available"]);
});

it("is one list titled Connections: every service, each outside tool and a last row to add a custom one", async () => {
  render(await IntegrationsPage());
  expect(screen.getByRole("heading", { name: "Connections" })).toBeTruthy();
  const items = screen.getAllByRole("listitem").map(li => li.textContent ?? "");
  expect(items.length).toBe(8 + 2 + 1);
  expect(items[0]).toContain("Notion"); expect(items[8]).toContain("File server"); expect(items[9]).toContain("Wiki");
  expect(items.at(-1)).toContain("Add a custom connection"); expect(items.at(-1)).toContain("MCP");
  expect(screen.getAllByRole("link", { name: "Add a custom connection" })[0].getAttribute("href")).toBe("/settings/connections/outside-tools/new");
});

it("shows Connect on a service not yet set up and Connected, with a link to its details, on one that is", async () => {
  render(await IntegrationsPage());
  const item = (name: string) => screen.getAllByRole("listitem").find(li => li.textContent?.includes(name))!;
  expect(within(item("Twenty CRM")).getByRole("link", { name: "Connect Twenty CRM" }).getAttribute("href")).toBe("/settings/connections/twenty");
  expect(within(item("Telegram (bot)")).getByText("Connected")).toBeTruthy();
  expect(within(item("Telegram (bot)")).getByRole("link", { name: "Telegram (bot)" }).getAttribute("href")).toBe("/settings/connections/telegram");
  expect(within(item("File server")).getByText("Works")).toBeTruthy();
  expect(within(item("Wiki")).getByRole("link", { name: "Connect Wiki" }).getAttribute("href")).toBe("/settings/connections/outside-tools/c2");
});

it("filters the rows by name as you type, and says when nothing matches", async () => {
  render(await IntegrationsPage());
  const search = screen.getByRole("searchbox", { name: "Search connections" });
  await userEvent.type(search, "tele");
  expect(screen.getAllByRole("listitem").map(li => li.textContent)).toEqual([expect.stringContaining("Telegram (bot)"), expect.stringContaining("Add a custom connection")]);
  await userEvent.clear(search); await userEvent.type(search, "zzz");
  expect(screen.getByRole("status").textContent).toContain("No connection matches");
});

it("still shows every row when the page is rendered without scripts", async () => {
  const html = renderToStaticMarkup(await IntegrationsPage());
  for (const name of ["Notion", "Twenty CRM", "Slack (bot)", "Telegram (bot)", "Karakeep", "Readability worker", "Model gateway", "Alerts", "File server", "Wiki", "Add a custom connection"]) expect(html).toContain(name);
});

it("shows the gateway card from the gateway itself: Connected only when reachable, otherwise what is wrong", () => {
  const status = (gateway: GatewayStatusView) =>
    buildIntegrationCards({ rows: rows(), credential: { kind: "unavailable" }, gateway }).find(c => c.id === "gateway")!.status;
  const state = (reachability: "unreachable" | "not-ready" | "readiness-unreadable", usage: Record<string, string[]> = {}): GatewayStatusView => ({ ...setUp("reachable", usage), status: { ...(setUp("reachable") as { status: object }).status, reachability } } as GatewayStatusView);
  expect(status(setUp("reachable"))).toBe("enabled");
  expect(status(state("unreachable", { "model-a": ["assistant"] }))).toBe("not-reachable");
  expect(status(state("not-ready"))).toBe("not-ready");
  expect(status(state("readiness-unreadable"))).toBe("unreadable");
  expect(STATUS_TEXT["not-reachable"]).toBe("Not reachable");
  expect(status(setUp("not-configured", { "model-a": ["assistant"] }))).toBe("not-set-up");
  expect(status(setUp("not-configured", null))).toBe("available");
  for (const kind of ["keeper-unavailable", "refused", "invalid", "sign-in-required"] as const) expect(status({ kind })).toBe("unavailable");
});

it("renders the gateway as Connected on the page even with no connection use recorded", async () => {
  m.rows.mockResolvedValue(rows());
  render(await IntegrationsPage());
  const li = screen.getAllByRole("listitem").find(x => x.textContent?.includes("Model gateway"))!;
  expect(within(li).getByText("Connected")).toBeTruthy();
});

it("an outside tool saved but not yet applied is Waiting, not Connected", () => {
  const c = [{ id: "1", slug: "t", displayName: "T", description: "" }];
  const uses = { t: [{ agent: "a", displayName: "A" }] };
  expect(outsideToolCards(c, uses, { a: { t: "pending" } })[0].status).toBe("waiting");
  expect(outsideToolCards(c, uses, { a: { t: "waiting-key" } })[0].status).toBe("waiting");
  expect(outsideToolCards(c, uses, { a: { t: "unavailable" } })[0].status).toBe("failed");
  expect(outsideToolCards(c, uses, null)[0].status).toBe("unavailable");
  expect(outsideToolCards(c, uses, { a: { t: "applied" } })[0].status).toBe("works");
  expect(outsideToolCards(c, {}, null)[0].status).toBe("available");
});

it("an outside tool that needs a sign-in is not shown as Connected", () => {
  const c = [{ id: "1", slug: "t", displayName: "T", description: "", authKind: "signin" }];
  const uses = { t: [{ agent: "a", displayName: "A" }] };
  expect(outsideToolCards(c, uses, { a: { t: "applied" } })[0].status).toBe("signin-later");
});

it("an outside tool that needs a sign-in says so whatever its agent count, and has no Connect button", async () => {
  const c = [{ id: "1", slug: "t", displayName: "T", description: "", authKind: "signin" }];
  for (const uses of [{}, { t: [] }, null]) expect(outsideToolCards(c, uses as never, null)[0].status).toBe("signin-later");
  expect(STATUS_TEXT["signin-later"]).toBe("Sign-in comes later");
  m.connectors.mockResolvedValue({ ok: true, value: [{ id: "c3", slug: "cal", displayName: "Calendar tool", description: "", authKind: "signin" }] });
  m.uses.mockResolvedValue({});
  render(await IntegrationsPage());
  const li = screen.getAllByRole("listitem").find(x => x.textContent?.includes("Calendar tool"))!;
  expect(within(li).getByText("Sign-in comes later")).toBeTruthy();
  expect(within(li).queryByRole("link", { name: "Connect Calendar tool" })).toBeNull();
});

it("a built-in service an agent may use, with no key or recorded use, says Allowed with no Connect button", async () => {
  const r = rows(["gateway", "telegram"]);
  r.find(x => x.connectionId === "twenty")!.usedBy = ["assistant"];
  m.rows.mockResolvedValue(r);
  render(await IntegrationsPage());
  const li = screen.getAllByRole("listitem").find(x => x.textContent?.includes("Twenty CRM"))!;
  expect(within(li).getByText("Allowed")).toBeTruthy();
  expect(within(li).queryByText("Connected")).toBeNull();
  expect(within(li).queryByRole("link", { name: "Connect Twenty CRM" })).toBeNull();
});

it("a row whose usage cannot be read says Status unavailable even when an agent has a grant", () => {
  const r = rows();
  Object.assign(r.find(x => x.connectionId === "slack")!, { status: "unavailable", usageUnavailable: true, usedBy: ["assistant"] });
  const cards = buildIntegrationCards({ rows: r, credential: { kind: "unavailable" }, gateway: setUp("not-configured") });
  expect(cards.find(c => c.id === "slack")!.status).toBe("unavailable");
});

it("calls Karakeep Connected only when the keeper says an agent has its key", async () => {
  const karakeep = () => screen.getAllByRole("listitem").find(x => x.textContent?.includes("Karakeep"))!;
  m.status.mockResolvedValue({ kind: "status", privateNote: "", connectors: [{ id: "karakeep", state: "not-connected" }] });
  render(await IntegrationsPage());
  expect(within(karakeep()).queryByText("Connected")).toBeNull();
  cleanup();
  m.status.mockResolvedValue({ kind: "status", privateNote: "", connectors: [{ id: "karakeep", state: "connected" }] });
  render(await IntegrationsPage());
  expect(within(karakeep()).getByText("Connected")).toBeTruthy();
});

describe("Karakeep and Twenty cards say what the keeper reports", () => {
  const card = (id: string, connectors?: object) => buildIntegrationCards({ rows: rows(), credential: { kind: "unavailable" }, gateway: setUp(), connectors: connectors as never }).find(c => c.id === id)!;
  const view = (id: string, state: string) => ({ kind: "status", privateNote: "", connectors: [{ id, state }] });
  it.each([["restarting", "waiting"], ["not-working", "failed"], ["put-back", "attention"], ["not-connected", "available"], ["connected", "enabled"]])("%s shows %s", (state, status) => {
    expect(card("karakeep", view("karakeep", state)).status).toBe(status);
    expect(card("twenty", view("crm", state)).status).toBe(status);
  });
  it("says status unavailable when the keeper cannot be read, but not when there was no session to ask with", () => {
    expect(card("karakeep", { kind: "unavailable" }).status).toBe("unavailable");
    expect(card("twenty", { kind: "unavailable" }).status).toBe("unavailable");
    expect(card("karakeep", undefined).status).toBe("available");
  });
});

describe("OpenAI and Mistral cards come from the keeper's rows and say what it reports", () => {
  const cards = (connectors?: object) => buildIntegrationCards({ rows: rows(), credential: { kind: "unavailable" }, gateway: setUp(), connectors: connectors as never });
  const view = (...list: [string, string][]) => ({ kind: "status", privateNote: "", connectors: list.map(([id, state]) => ({ id, state })) });
  it("shows a card only for a vendor the keeper lists, with the keeper's word", () => {
    expect(cards(undefined).some(c => c.id === "openai" || c.id === "mistral")).toBe(false);
    expect(cards({ kind: "unavailable" }).some(c => c.id === "openai")).toBe(false);
    const list = cards(view(["openai", "connected"], ["mistral", "restarting"]));
    expect(list.find(c => c.id === "openai")).toMatchObject({ name: "OpenAI", status: "enabled", href: "/settings/connections/openai" });
    expect(list.find(c => c.id === "mistral")?.status).toBe("waiting");
    expect(cards(view(["openai", "not-connected"])).find(c => c.id === "openai")?.status).toBe("available");
  });
});

describe("an outside server that needs a token says what the keeper confirms", () => {
  const c = [{ id: "1", slug: "t", displayName: "T", description: "", authKind: "token" }];
  const uses = { t: [{ agent: "a", displayName: "A", needsKey: true }, { agent: "b", displayName: "B", needsKey: true }] };
  const applied = { a: { t: "applied" as const }, b: { t: "applied" as const } };
  it("is Works only when every agent's token is confirmed", () => {
    expect(outsideToolCards(c, uses, applied, { a: { t: { state: "works" } }, b: { t: { state: "works" } } })[0].status).toBe("works");
  });
  it("is Needs attention, with what to do, when a token no longer works", () => {
    const card = outsideToolCards(c, uses, applied, { a: { t: { state: "works" } }, b: { t: { state: "needs-attention", code: "binding.scope" } } })[0];
    expect(card.status).toBe("attention");
    expect(card.note).toMatch(/replace the token/);
    expect(STATUS_TEXT[card.status]).toBe("Needs attention");
  });
  it("is Allowed, not set up when no token is saved, and never Works when the keeper was not asked", () => {
    expect(outsideToolCards(c, uses, applied, { a: { t: { state: "not-set-up" } }, b: { t: { state: "works" } } })[0].status).toBe("not-set-up");
    expect(STATUS_TEXT["not-set-up"]).toBe("Allowed, not set up");
    expect(outsideToolCards(c, uses, applied, null)[0].status).toBe("unavailable");
  });
});
