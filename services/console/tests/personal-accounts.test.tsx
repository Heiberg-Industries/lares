// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
const m = vi.hoisted(() => ({ member: vi.fn(), owner: vi.fn(), list: vi.fn(), uses: vi.fn(), remove: vi.fn(), refresh: vi.fn(), agents: vi.fn() }));
vi.mock("../lib/auth", () => ({ requirePage: m.member, mayUse: (member: unknown, level: string) => !!member && (level === "member" || m.owner(member)),
  memberAuditAddress: async () => "person@example.test", consoleLevel: (member: unknown) => !member ? null : m.owner(member) ? "owner" : "member" }));
vi.mock("../lib/db", () => ({ pool: {} }));
vi.mock("@lares/agent-kit/account-store", () => ({ PgAccountStore: class { list = m.list; } }));
vi.mock("../lib/agents", () => ({ listAgents: m.agents }));
vi.mock("../lib/agent-mailbox", () => ({ listAgentUses: m.uses }));
vi.mock("../app/actions/accounts", () => ({ removeAccount: m.remove }));
vi.mock("../app/actions/members", () => ({ signOutEverywhere: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: m.refresh }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: React.ComponentProps<"a">) => <a href={href}>{children}</a> }));
import AccountsPage from "../app/settings/your-accounts/page";
import MembershipPage from "../app/settings/account/page";

const google = { id: "stable-account", connectorId: "google", providerAccount: { label: "owner@example.com" }, generation: 7, status: "ok" };
const microsoft = { id: "ms-account", connectorId: "microsoft", providerAccount: { label: "work@example.com" }, generation: 2, status: "ok" };
const show = async (params = {}) => render(await AccountsPage({ searchParams: Promise.resolve(params) }));
const account = (id: string) => document.querySelector(`[data-account="${id}"]`) as HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  m.member.mockResolvedValue({ id: "member-a", role: "member" }); m.owner.mockReturnValue(false);
  m.uses.mockResolvedValue([{ agent: "writer", accountId: "stable-account" }, { agent: "other", accountId: "elsewhere" }]);
  m.agents.mockResolvedValue([{ name: "writer", displayName: "Writer" }]);
  m.list.mockResolvedValue([]); m.remove.mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); for (const k of Object.keys(process.env)) if (/^GOOGLE_CLIENT_(ID|SECRET)_(ONLY|ONE|TWO)$/.test(k)) delete process.env[k]; });

it("shows an empty list with one Add account button, and reads only the member's own accounts", async () => {
  await show();
  expect(m.list).toHaveBeenCalledWith("member-a");
  expect(screen.getByRole("heading", { name: "Your accounts" })).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Add account" })).toHaveLength(1);
  expect(document.body.textContent).toContain("No accounts yet");
  expect(document.body.textContent).toContain("More services come later.");
  expect(screen.queryByRole("link", { name: "Integrations" })).toBeNull();
});

it("links to Integrations only for the owner", async () => {
  m.owner.mockReturnValue(true);
  await show();
  expect(screen.getByRole("link", { name: "Integrations" }).getAttribute("href")).toBe("/settings/connections");
});

const openAdd = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Add account" }));
  return (await screen.findByRole("dialog")).querySelector("form")!;
};

it("asks for no email address when one Google app is set up, and posts the permission choice", async () => {
  process.env.GOOGLE_CLIENT_ID_ONLY = "id"; process.env.GOOGLE_CLIENT_SECRET_ONLY = "secret";
  await show();
  const form = await openAdd();
  expect(form.getAttribute("action")).toBe("/api/accounts/google/start");
  expect(form.querySelector('input[name="intent"]')!.getAttribute("value")).toBe("new");
  expect(form.querySelector('input[name="email"]')).toBeNull();
  expect(form.querySelector('input[type="email"]')).toBeNull();
  expect(form.querySelector('select[name="org"]')).toBeNull();
  expect((form.querySelector('select[name="power"]') as HTMLSelectElement).value).toBe("read");
});

it("offers a dropdown, never a typed address, when several Google apps are set up", async () => {
  process.env.GOOGLE_CLIENT_ID_ONE = "id1"; process.env.GOOGLE_CLIENT_SECRET_ONE = "s1";
  process.env.GOOGLE_CLIENT_ID_TWO = "id2"; process.env.GOOGLE_CLIENT_SECRET_TWO = "s2";
  await show();
  const form = await openAdd();
  const org = form.querySelector('select[name="org"]') as HTMLSelectElement;
  expect([...org.options].map(o => o.value)).toEqual(["one", "two"]);
  expect(form.querySelector('input[type="email"]')).toBeNull();
});

it("lists Microsoft in the same Add account choice and posts to its own start route", async () => {
  await show();
  const form = await openAdd();
  const provider = within(form).getByRole("combobox", { name: /Connect with/ });
  await userEvent.selectOptions(provider, "microsoft");
  expect(form.getAttribute("action")).toBe("/api/accounts/microsoft/start");
  expect(form.querySelector('input[name="email"]')).toBeNull();
  expect(form.querySelector('select[name="org"]')).toBeNull();
});

it("shows every connected account with one status word, so a second account can sit beside the first", async () => {
  m.list.mockResolvedValue([{ ...google, lastUsedAt: "2026-11-19T10:00:00.000Z" }, { ...google, id: "second", providerAccount: { label: "second@example.com" } }, microsoft]);
  await show({ added: "x" });
  expect(screen.getByRole("status").textContent).toBe("Account connected.");
  expect(document.querySelectorAll("[data-account]")).toHaveLength(3);
  expect(account("stable-account").textContent).toContain("Working");
  expect(account("stable-account").textContent).toContain("Last read 2026-11-19");
  expect(account("second").textContent).toContain("Working");
  expect(account("second").textContent).not.toContain("Last read");
  expect(account("ms-account").textContent).toContain("Microsoft · Working");
  expect(account("stable-account").textContent).toContain("Used by: Writer");
  expect(document.body.textContent).not.toContain("other");
  expect(screen.getAllByRole("button", { name: "Add account" })).toHaveLength(1);
});

it("reconnects by stable account id and generation", async () => {
  m.list.mockResolvedValue([google]);
  await show();
  await userEvent.click(screen.getByRole("button", { name: /Actions for owner@example.com/ }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));
  const form = (await screen.findByRole("dialog")).querySelector("form")!;
  expect(form.getAttribute("action")).toBe("/api/accounts/google/start");
  expect(form.querySelector('input[name="intent"]')!.getAttribute("value")).toBe("reconnect");
  expect(form.querySelector('input[name="accountId"]')!.getAttribute("value")).toBe("stable-account");
  expect(form.querySelector('input[name="generation"]')!.getAttribute("value")).toBe("7");
  expect(form.querySelector('input[name="email"]')).toBeNull();
});

it("disconnects through the existing action with the account id and generation", async () => {
  m.list.mockResolvedValue([google]);
  await show();
  await userEvent.click(screen.getByRole("button", { name: /Actions for owner@example.com/ }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Disconnect" }));
  await waitFor(() => expect(m.remove).toHaveBeenCalledWith({ accountId: "stable-account", generation: 7 }));
  expect(m.refresh).toHaveBeenCalled();
});

it("gives each state one status word and a plain sentence naming the address", async () => {
  m.uses.mockResolvedValue([]);
  const cases: [string, string, string][] = [
    ["needs_reconsent", "Needs reconnect", "owner@example.com needs your permission again. Reconnect it."],
    ["revoked", "Needs reconnect", "owner@example.com was disconnected at Google. Reconnect it to use it again."],
    ["error", "Failed", "owner@example.com could not be checked. Try reconnecting it."],
  ];
  for (const [status, word, sentence] of cases) {
    m.list.mockResolvedValue([{ ...google, status }, microsoft]);
    await show();
    expect(account("stable-account").textContent).toContain(word);
    expect(account("stable-account").textContent).not.toContain("Working");
    expect(account("stable-account").textContent).toContain(sentence);
    expect(account("stable-account").textContent).not.toContain("paused");
    expect(document.body.textContent).not.toContain("another mailbox");
    expect(account("ms-account").textContent).toContain("Working");
    cleanup();
  }
});

it("names Microsoft, not Google, when a Microsoft account was disconnected", async () => {
  m.uses.mockResolvedValue([]);
  m.list.mockResolvedValue([{ ...microsoft, status: "revoked" }]);
  await show();
  expect(account("ms-account").textContent).toContain("was disconnected at Microsoft.");
});

it("adds that an agent is paused when one works on the problem account", async () => {
  m.list.mockResolvedValue([{ ...google, status: "revoked" }]);
  await show();
  expect(account("stable-account").textContent).toContain("Reconnect it to use it again. An agent that works on it is paused until then.");
});

it("explains a missing Google client prominently, with the install guide link", async () => {
  m.list.mockResolvedValue([google]);
  await show({ error: "google-client-missing" });
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("Google could not be connected yet.");
  expect(alert.textContent).toContain("second Google client");
  expect(alert.textContent).not.toContain("The account could not be connected. Try again.");
  const link = within(alert).getByRole("link", { name: "open the install guide" });
  expect(link.getAttribute("href")).toContain("docs/install.md#8-doors-outside-tools-and-integrations");
});

it("keeps technical words and raw errors off the page", async () => {
  m.list.mockResolvedValue([google]);
  await show({ error: "PRIVATE PROVIDER RESPONSE" });
  expect(screen.getByRole("alert").querySelector(".lares-notice-body")!.textContent).toBe("The account could not be connected. Try again.");
  const text = document.body.textContent!;
  for (const word of ["PRIVATE", "partial", "credentials", "consumers", "catalogue", "scope"]) expect(text).not.toContain(word);
});

it("says so when the accounts cannot be read, instead of an empty list", async () => {
  m.list.mockRejectedValue(new Error("PRIVATE DATABASE ERROR"));
  await show();
  expect(document.body.textContent).toContain("Your accounts are unavailable");
  expect(document.body.textContent).not.toContain("PRIVATE");
  expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
});

it("moves the personal accounts off the membership page, leaving a link", async () => {
  render(await MembershipPage({ searchParams: Promise.resolve({}) }));
  expect(m.list).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "Your accounts" }).getAttribute("href")).toBe("/settings/your-accounts");
  expect(document.body.textContent).toContain("Private chat is available");
  expect(document.body.textContent).not.toContain("Your personal accounts");
});

it("shows the agent id when no display name is known", async () => {
  m.list.mockResolvedValue([google]); m.agents.mockResolvedValue([]);
  await show();
  expect(document.body.textContent).toContain("Used by: writer");
});
