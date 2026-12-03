// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
const path = vi.hoisted(() => ({ current: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => path.current }));
vi.mock("next/link", () => ({ default: ({ href, children, ...p }: React.ComponentProps<"a">) => <a href={href} {...p}>{children}</a> }));
vi.mock("../components/ThemeControl", () => ({ ThemeControl: () => <div role="group" aria-label="Color theme" />, useConsoleTheme: () => ({ theme: "system", onChange: () => {} }) }));
vi.mock("../components/InboxDot", () => ({ InboxDot: () => <span data-testid="unread-dot" /> }));
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAIN_MENU, Nav, OWNER_ONLY_PAGES, SETTINGS_MENU, currentHref, mainMenuFor, settingsMenuFor, settingsPagesFor, type MenuPage } from "../components/Nav";
afterEach(() => { cleanup(); path.current = "/"; });

/** The sidebar as a person reads it: group labels, then each entry as "words -> address", or "words (coming)". */
function menu(root: HTMLElement) {
  return [...root.querySelectorAll("[data-slot=sidebar-group-label], [data-slot=sidebar-subheading], [data-slot=person], [data-slot=sidebar-menu-button], [role=group]")].map((el) => {
    if (el.matches("[data-slot=sidebar-group-label]")) return `# ${el.textContent}`;
    if (el.matches("[data-slot=sidebar-subheading]")) return `## ${el.textContent}`;
    if (el.matches("[data-slot=person]")) return `Signed in: ${el.textContent}`;
    if (el.matches("[role=group]")) return `Appearance: ${el.getAttribute("aria-label")}`;
    const words = el.querySelector("span")?.textContent;
    if (el.getAttribute("aria-disabled") === "true") return `${words} (coming)`;
    if (el.hasAttribute("aria-expanded")) return `${words} [folded: ${el.getAttribute("aria-expanded") === "false"}]`;
    return el.tagName === "A" ? `${words} -> ${el.getAttribute("href")}` : `${words} [button]`;
  });
}
const sidebar = () => document.querySelector("aside[data-slot=sidebar]") as HTMLElement;
const gear = () => within(sidebar()).getByRole("link", { name: "Settings" }).getAttribute("href");
const current = () => within(sidebar()).getAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("href"));
const FOOTER = ["Appearance: Color theme", "Sign out [button]"];

describe("the main menu", () => {
  it("is Home, Chat, Reviews and Activity, with the person's name, a gear to Settings, Appearance and Sign out", () => {
    render(<Nav level="owner" person="Alex Doe" />);
    expect(menu(sidebar())).toEqual([
      "Home -> /", "Chat -> /chat", "Reviews -> /reviews", "Activity -> /activity",
      "Signed in: Alex Doe", ...FOOTER,
    ]);
    expect(gear()).toBe("/settings");
  });

  it("is the same for an admin", () => {
    render(<Nav level="admin" person="Robin Doe" />);
    expect(menu(sidebar()).slice(0, 4)).toEqual(["Home -> /", "Chat -> /chat", "Reviews -> /reviews", "Activity -> /activity"]);
  });

  it("keeps the unread dot on the owner's Chat, and signs out by posting to the same address as before", () => {
    render(<Nav level="owner" />);
    const side = within(sidebar());
    expect(within(side.getByRole("link", { name: "Chat" })).getByTestId("unread-dot")).toBeTruthy();
    expect(side.getAllByTestId("unread-dot")).toHaveLength(1);
    const form = side.getByRole("button", { name: "Sign out" }).closest("form")!;
    expect([form.getAttribute("action"), form.getAttribute("method")]).toEqual(["/api/auth/logout", "post"]);
  });

  it("gives a member Chat only, and never mounts the owner's inbox dot", () => {
    path.current = "/chat";
    render(<Nav level="member" person="Sam Doe" />);
    expect(menu(sidebar())).toEqual(["Chat -> /chat", "Signed in: Sam Doe", ...FOOTER]);
    expect(within(sidebar()).queryByTestId("unread-dot")).toBeNull();
  });

  it("marks the page it is on, and Activity for both of its tabs", () => {
    for (const [pathname, href] of [["/", "/"], ["/chat/some-agent", "/chat"], ["/reviews", "/reviews"], ["/activity/alerts", "/activity"], ["/activity/permission-checks", "/activity"]] as const) {
      path.current = pathname; cleanup(); render(<Nav level="owner" />);
      expect(current(), pathname).toEqual([href]);
    }
  });
});

describe("the Settings menu", () => {
  it("is the agreed list for the owner, in order, with Advanced folded", () => {
    path.current = "/settings/profile";
    render(<Nav level="owner" person="Alex Doe" />);
    expect(menu(sidebar())).toEqual([
      "Back to Lares -> /",
      "# You", "Profile -> /settings/profile", "Your accounts -> /settings/your-accounts", "Account -> /settings/account",
      "# Your agent", "Personality -> /settings/personality", "Writing style -> /settings/writing-style", "Memory -> /settings/memory", "Knowledge (coming)",
      "## What it does", "Deadlines -> /settings/deadlines", "Meetings -> /settings/meetings",
      "# Connections", "Connections -> /settings/connections",
      "# Business", "General -> /settings/general", "Members -> /settings/members", "Brands (coming)",
      "Advanced [folded: true]",
      "Signed in: Alex Doe", ...FOOTER,
    ]);
    expect(current()).toEqual(["/settings/profile"]);
  });

  it("unfolds Advanced when clicked", async () => {
    path.current = "/settings/profile";
    render(<Nav level="owner" />);
    await userEvent.setup().click(within(sidebar()).getByRole("button", { name: "Advanced" }));
    expect(menu(sidebar()).slice(menu(sidebar()).indexOf("Advanced [folded: false]") + 1, -3)).toEqual([
      "Models and keys -> /settings/models-and-keys", "Business data and CRM -> /settings/business-data-and-crm",
      "Quiet hours and delivery -> /settings/quiet-hours-and-delivery", "Alert routing -> /settings/alert-routing",
      "Backups -> /settings/backups", "Updates -> /settings/updates",
    ]);
  });

  it("starts with Advanced open when the page is inside it", () => {
    path.current = "/settings/backups";
    render(<Nav level="owner" />);
    expect(menu(sidebar())).toContain("Advanced [folded: false]");
    expect(current()).toEqual(["/settings/backups"]);
  });

  it("opens Advanced when the person moves into it without the menu remounting", () => {
    path.current = "/settings/profile";
    const view = render(<Nav level="owner" />);
    expect(menu(sidebar())).toContain("Advanced [folded: true]");
    path.current = "/settings/backups";
    view.rerender(<Nav level="owner" />);
    expect(menu(sidebar())).toContain("Advanced [folded: false]");
  });

  it("is the owner's menu without Members, General, Backups, Models and keys and Updates for an admin", () => {
    path.current = "/settings/profile";
    render(<Nav level="admin" person="Robin Doe" />);
    expect(menu(sidebar())).toEqual([
      "Back to Lares -> /",
      "# You", "Profile -> /settings/profile", "Your accounts -> /settings/your-accounts", "Account -> /settings/account",
      "# Your agent", "Personality -> /settings/personality", "Writing style -> /settings/writing-style", "Memory -> /settings/memory",
      "## What it does", "Deadlines -> /settings/deadlines", "Meetings -> /settings/meetings",
      "# Connections", "Connections -> /settings/connections",
      "Advanced [folded: true]",
      "Signed in: Robin Doe", ...FOOTER,
    ]);
    expect(settingsPagesFor("admin").map((p) => p.href)).toEqual(settingsPagesFor("owner").map((p) => p.href).filter((href) => !OWNER_ONLY_PAGES.includes(href)));
  });

  it("is Your accounts and Account for a member, who goes back to Chat", () => {
    path.current = "/settings/your-accounts";
    render(<Nav level="member" person="Sam Doe" />);
    expect(menu(sidebar())).toEqual([
      "Back to Lares -> /chat",
      "# You", "Your accounts -> /settings/your-accounts", "Account -> /settings/account",
      "Signed in: Sam Doe", ...FOOTER,
    ]);
  });

  it("marks the one page it is on, however deep the address", () => {
    for (const [pathname, href] of [
      ["/settings/personality", "/settings/personality"],
      ["/settings/personality/some-agent/edit", "/settings/personality"],
      ["/settings/connections/notion", "/settings/connections"],
      ["/settings/connections/outside-tools/new", "/settings/connections"],
      ["/settings/alert-routing/catalogue", "/settings/alert-routing"],
      ["/settings/account", "/settings/account"],
    ] as const) {
      path.current = pathname; cleanup(); render(<Nav level="owner" />);
      expect(current(), pathname).toEqual([href]);
    }
  });

  it("is none of them on an address the menu does not have", () => {
    path.current = "/somewhere-else"; render(<Nav level="owner" />);
    expect(current()).toEqual([]);
  });

  it("gives every entry an icon of its own", () => {
    const icons = [...MAIN_MENU, ...SETTINGS_MENU.flatMap((group) => group.items)].flatMap((entry) => ("Icon" in entry ? [entry.Icon] : []));
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("shows Coming entries as plain text: not links or buttons, and nothing happens on click", () => {
    path.current = "/settings/profile";
    render(<Nav level="owner" />);
    for (const label of ["Knowledge", "Brands"]) {
      const entry = within(sidebar()).getByText(label).closest("[data-slot=sidebar-menu-button]") as HTMLElement;
      expect(entry.getAttribute("aria-disabled"), label).toBe("true");
      expect(entry.textContent, label).toBe(`${label}Coming`);
      expect(entry.tagName, label).toBe("SPAN");
      expect(entry.closest("a, button"), label).toBeNull();
      expect(entry.hasAttribute("tabindex") || entry.hasAttribute("href"), label).toBe(false);
    }
  });
});

describe("who is offered what", () => {
  const inventory = JSON.parse(readFileSync(join(__dirname, "actions/action-inventory.json"), "utf8")) as { pages: { id: string; kind: string; see: string }[] };
  const level = new Map(inventory.pages.filter((p) => p.kind === "page").map((p) => [p.id, p.see]));
  const hrefs = (pages: MenuPage[]) => pages.map((page) => page.href);

  it("every page in either menu is opened at the level the menu says, by the page itself", () => {
    for (const page of [...MAIN_MENU, ...SETTINGS_MENU.flatMap((group) => group.items).filter((item): item is MenuPage => "href" in item)]) {
      expect(level.get(page.href), page.href).toBe(page.level);
    }
  });

  it("OWNER_ONLY_PAGES is exactly the owner-only pages the menus offer", () => {
    const offered = [...MAIN_MENU, ...settingsPagesFor("owner")].map((page) => page.href);
    expect(OWNER_ONLY_PAGES.slice().sort()).toEqual(offered.filter((href) => level.get(href) === "owner").sort());
    expect(OWNER_ONLY_PAGES.slice().sort()).toEqual(["/settings/backups", "/settings/business-data-and-crm", "/settings/general", "/settings/members", "/settings/models-and-keys", "/settings/updates"]);
  });

  it("an admin is offered every page an admin may open from the menus, and a member only what a member may", () => {
    expect(hrefs(mainMenuFor("admin"))).toEqual(["/", "/chat", "/reviews", "/activity"]);
    expect(hrefs(mainMenuFor("member"))).toEqual(["/chat"]);
    for (const href of hrefs(settingsPagesFor("admin"))) expect(["admin", "member"], href).toContain(level.get(href));
    for (const href of hrefs(settingsPagesFor("member"))) expect(level.get(href), href).toBe("member");
    expect(hrefs(settingsPagesFor("member"))).toEqual(["/settings/your-accounts", "/settings/account"]);
    expect(settingsMenuFor("admin").some((group) => group.items.some((item) => "coming" in item))).toBe(false);
  });
});

describe("the current page", () => {
  it("prefers the longer address when two entries match", () => {
    const Icon = () => null;
    const pages = [{ href: "/a", label: "A", Icon, level: "admin" as const }, { href: "/a/b", label: "B", Icon, level: "admin" as const }, { href: "/", label: "Home", Icon, level: "admin" as const }];
    expect(currentHref("/a/b/c", pages)).toBe("/a/b");
    expect(currentHref("/a/x", pages)).toBe("/a");
    expect(currentHref("/ab", pages)).toBeNull();
    expect(currentHref("/", pages)).toBe("/");
  });
});

describe("the menu on a phone", () => {
  it("opens as a named sheet from a button that says whether it is open, closes on Escape and hands focus back", async () => {
    const user = userEvent.setup();
    render(<Nav level="owner" />);
    const button = screen.getByRole("button", { name: "Open navigation" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(button);
    const sheet = screen.getByRole("dialog", { name: "Console navigation" });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(within(sheet).getByRole("link", { name: "Reviews" }).getAttribute("href")).toBe("/reviews");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("opens the Settings menu the same way, and closes when a page is chosen", async () => {
    const user = userEvent.setup();
    path.current = "/settings/profile";
    render(<Nav level="owner" />);
    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    const link = within(screen.getByRole("dialog", { name: "Settings navigation" })).getByRole("link", { name: "Deadlines" });
    link.addEventListener("click", (event) => event.preventDefault());
    await user.click(link);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
