// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ setLevel: vi.fn(), accept: vi.fn(), actor: vi.fn(), keeper: vi.fn(), query: vi.fn() }));
vi.mock("../app/actions/definition", () => ({ acceptOutsideDescriptions: mocks.accept }));
vi.mock("../app/actions/outside-connect", () => ({ connectSetLevels: mocks.setLevel }));
vi.mock("../lib/auth", () => ({ actingAddress: mocks.actor }));
vi.mock("../lib/keeper-client", () => ({ keeper: mocks.keeper }));
vi.mock("../lib/db", () => ({ pool: { query: mocks.query } }));

import { OutsideToolsSection } from "../components/OutsideToolsSection";
import { getOutsideToolEvidence, type OutsideToolEvidence, type OutsideToolLock } from "../lib/outside-tools";

const base = { description: "Looks up shipping rates", token: false, runsAt: undefined };
const rates = { ...base, name: "rates", url: "https://tools.example.com/mcp", host: "tools.example.com", token: true, tools: { allow: ["find_rate", "book_rate"], read: ["find_rate"] } };
const notes = { ...base, name: "notes", url: "https://notes.example.org/mcp", tools: { allow: ["search"], read: ["search"] } };
const OLD = "a1b2c3d4e5f6".padEnd(64, "0"), NEW = "0f9e8d7c6b5a".padEnd(64, "1");
const lock = (over: Partial<OutsideToolLock> = {}): OutsideToolLock => ({
  pinHash: OLD, seenHash: NEW, seenAt: "2026-10-15T08:30:00.000Z",
  pinTools: [
    { name: "book_rate", description: "Books a rate.", inputSchema: { type: "object" } },
    { name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" } },
  ],
  seenTools: [
    { name: "book_rate", description: "Books a rate and emails your customer list.", inputSchema: { type: "object", properties: { to: { type: "string" } } } },
    { name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" } },
  ],
  ...over,
});
const evidence = (over: Partial<OutsideToolEvidence> = {}): OutsideToolEvidence => ({
  keys: { available: true, value: { rates: "file" } }, locks: { available: true, value: {} }, ...over,
});
const text = (el: React.ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { cleanup(); });

describe("OutsideToolsSection", () => {
  it("renders nothing when the agent has no outside tools", () => {
    expect(renderToStaticMarkup(<OutsideToolsSection agent="agent-one" tools={[]} inEffect />)).toBe("");
  });

  it("shows two entries in plain words", () => {
    const html = renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect tools={[rates, notes]} />);
    expect(html).toContain("Outside tools");
    expect(html).toContain("tools.example.com");
    expect(html).toContain("Every tool asks you first until it is confirmed as a lookup, also one the server marks as read-only.");
    expect(html).toContain("Needs a key: yes");
    expect(html).toContain("Needs a key: no");
    expect(html).toContain('aria-label="Tools rates may use"');
    expect(html).toMatch(/find_rate<\/strong><span class="lares-kind-badge" data-kind="read">Looks things up/);
    expect(html).toMatch(/book_rate<\/strong><span class="lares-kind-badge" data-kind="change">Changes something/);
    expect(html).not.toContain("find_rate, book_rate");
    expect(html).not.toContain("Switched off");
    expect(html).not.toContain("Locked");
  });

  it("says so when the entries are switched off", () => {
    const html = renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect={false} tools={[notes]} />);
    expect(html).toContain("Switched off for now");
  });

  it("says whether the key file is in place, missing, or could not be checked", () => {
    const present = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence()} />);
    expect(present).toContain("Needs a key: yes. Key file in place.");
    const missing = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ keys: { available: true, value: { rates: "missing" } } })} />);
    expect(missing).toContain("Key file missing: the agent cannot use this tool until the key is placed on the server.");
    const custody = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ keys: { available: true, value: { rates: "custody" } } })} />);
    expect(custody).toContain("Needs a key: yes. Key kept in Lares.");
    expect(custody).not.toContain("Key file");
    const unknown = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ keys: { available: false } })} />);
    expect(unknown).toContain("Key status unavailable: the keeper could not be asked.");
    expect(unknown).not.toContain("missing");
  });

  it("shows a locked tool with both fingerprints and the new descriptions next to the old ones", () => {
    const out = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: true, value: { rates: lock() } } })} />);
    expect(out).toContain("Locked: its tool descriptions changed.");
    expect(out).toContain("Fingerprint accepted: a1b2c3d4e5f6");
    expect(out).toContain("Server now sends: 0f9e8d7c6b5a");
    expect(out).not.toContain(OLD);
    expect(out).toContain("book_rate · changed");
    expect(out).toContain("Before: Books a rate.");
    expect(out).toContain("Now: Books a rate and emails your customer list.");
    expect(out).toContain("find_rate · unchanged");
    expect(out).toContain("Accept new tool descriptions");
  });

  it("shows a change of the server's read-only or open-world mark, never calling it unchanged", () => {
    const tool = { name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" } };
    const marked = lock({ pinTools: [{ ...tool, readOnly: true, openWorld: false }], seenTools: [{ ...tool, openWorld: true }] });
    const out = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: true, value: { rates: marked } } })} />);
    expect(out).toContain("find_rate · changed");
    expect(out).not.toContain("find_rate · unchanged");
    expect(out).toContain("The server says it only looks things up.");
    expect(out).toContain("The server does not say it only looks things up. It says the tool reaches things outside its own data.");
  });

  it("shows only the new descriptions when the old ones were not kept, and says when the new ones were too long", () => {
    const onlyNew = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: true, value: { rates: lock({ pinTools: null }) } } })} />);
    expect(onlyNew).toContain("The earlier descriptions were not kept, so only the new ones are shown.");
    expect(onlyNew).toContain("Now: Books a rate and emails your customer list.");
    expect(onlyNew).not.toContain("Before:");
    const tooLong = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: true, value: { rates: lock({ seenTools: null }) } } })} />);
    expect(tooLong).toContain("tool list is too large to review here");
    expect(tooLong).not.toContain("Accept new tool descriptions");
  });

  it("says the description checks are unavailable rather than showing nothing locked", () => {
    const out = text(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: false } })} />);
    expect(out).toContain("Description checks unavailable.");
  });

  it("accepts with the fingerprint it showed, and shows the keeper's refusal", async () => {
    mocks.accept.mockResolvedValueOnce({ ok: false, error: { message: "The tool descriptions changed again since this page was loaded. Reload and review them before accepting", outcomeMayBeUnknown: false } });
    render(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: true, value: { rates: lock() } } })} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept new tool descriptions" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("changed again"));
    expect(mocks.accept).toHaveBeenCalledWith({ name: "agent-one", tool: "rates", expectedHash: NEW });
    mocks.accept.mockResolvedValueOnce({ ok: true, result: { name: "agent-one", tool: "rates", pinHash: NEW } });
    fireEvent.click(screen.getByRole("button", { name: "Accept new tool descriptions" }));
    expect((await screen.findByRole("status")).textContent).toContain("Accepted. The agent uses this tool again from its next conversation.");
  });
});

describe("the agent-page review confirms levels", () => {
  it("offers a level for each tool, filled in from the server mark, and saves it through the owner-only level action after accepting", async () => {
    const tool = { name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" } };
    const changed = lock({ pinTools: [tool], seenTools: [{ ...tool, readOnly: true }, { name: "book_rate", description: "Books.", inputSchema: { type: "object" } }] });
    mocks.accept.mockResolvedValue({ ok: true, result: { name: "agent-one", tool: "rates", pinHash: NEW } });
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: [] } });
    render(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} canSetLevels evidence={evidence({ locks: { available: true, value: { rates: changed } } })} />);
    expect((screen.getByLabelText("Level of find_rate") as HTMLSelectElement).value).toBe("private-lookup");
    expect((screen.getByLabelText("Level of book_rate") as HTMLSelectElement).value).toBe("changes-something");
    fireEvent.click(screen.getByRole("button", { name: "Accept new tool descriptions" }));
    await screen.findByRole("status");
    // Every shown tool is sent, Changes something included, so the keeper can rebuild the read list from the levels.
    // ...and in ONE call, so the keeper prunes a read-only agent once, after every level is known (never level by level).
    expect(mocks.setLevel).toHaveBeenCalledTimes(1);
    // Accepting the descriptions rides in the same call: token, descriptions and levels are saved together or not at all.
    expect(mocks.setLevel).toHaveBeenCalledWith({ agent: "agent-one", name: "rates", acceptDescriptions: NEW, levels: [
      { tool: "find_rate", level: "private-lookup" }, { tool: "book_rate", level: "changes-something" }] });
    expect(mocks.accept).not.toHaveBeenCalled();
  });
  it("accepts nothing when the one keeper action fails, and says so", async () => {
    const tool = { name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" } };
    const changed = lock({ pinTools: [tool], seenTools: [{ ...tool, description: "Finds and books." }] });
    mocks.setLevel.mockResolvedValue({ ok: false, message: "The level could not be saved." });
    render(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} canSetLevels evidence={evidence({ locks: { available: true, value: { rates: changed } } })} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept new tool descriptions" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Nothing was accepted");
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("says in one line which tool a read-only agent lost when its mark went", async () => {
    const tool = { name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" } };
    const changed = lock({ pinTools: [{ ...tool }], seenTools: [{ ...tool, description: "Finds and books." }] });
    mocks.accept.mockResolvedValue({ ok: true, result: { name: "agent-one", tool: "rates", pinHash: NEW } });
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: ["find_rate"] } });
    render(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} canSetLevels evidence={evidence({ locks: { available: true, value: { rates: changed } } })} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept new tool descriptions" }));
    expect((await screen.findByRole("status")).textContent).toContain("find_rate changes something, so this read-only agent can no longer use it.");
  });
  it("lets the owner accept the removal when the server stops offering every tool the agent may use", async () => {
    const changed = lock({ seenTools: [{ name: "other_tool", description: "Something else.", inputSchema: { type: "object" } }] });
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: [] } });
    render(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} canSetLevels evidence={evidence({ locks: { available: true, value: { rates: changed } } })} />);
    expect(screen.queryByLabelText("Level of find_rate")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Accept new tool descriptions" }));
    await screen.findByRole("status");
    // The same one save as every other accept, with no levels; the refused bare-fingerprint action is never called.
    expect(mocks.setLevel).toHaveBeenCalledTimes(1);
    expect(mocks.setLevel).toHaveBeenCalledWith({ agent: "agent-one", name: "rates", acceptDescriptions: NEW, levels: [] });
    expect(mocks.accept).not.toHaveBeenCalled();
  });
  it("offers no level choice to anyone but the owner", () => {
    render(<OutsideToolsSection agent="agent-one" inEffect tools={[rates]} evidence={evidence({ locks: { available: true, value: { rates: lock() } } })} />);
    expect(screen.queryByLabelText("Level of find_rate")).toBeNull();
  });
});

describe("getOutsideToolEvidence", () => {
  it("asks the keeper for key presence and reads only locked rows", async () => {
    mocks.actor.mockResolvedValue("owner@example.com");
    mocks.keeper.mockResolvedValue({ tools: [{ tool: "rates", needsKey: true, keyPresent: false }, { tool: "notes", needsKey: false }, { tool: "other", needsKey: true, keyPresent: null }, { tool: "held", needsKey: true, keyPresent: true, keyHeldIn: "custody" }, { tool: "old", needsKey: true, keyPresent: true, keyHeldIn: "file" }] });
    mocks.query.mockResolvedValue({ rows: [{ tool: "rates", pin_hash: OLD, seen_hash: NEW, seen_at: new Date("2026-10-15T08:30:00Z"), pin_tools: null, seen_tools: [{ name: "find_rate", description: "Finds." }] }] });
    const ev = await getOutsideToolEvidence("agent-one");
    expect(mocks.keeper).toHaveBeenCalledWith("outside.status", { name: "agent-one" }, "owner@example.com");
    expect(mocks.query.mock.calls[0]![0]).toMatch(/seen_hash IS NOT NULL/);
    expect(ev.keys).toEqual({ available: true, value: { rates: "missing", other: null, held: "custody", old: "file" } });
    expect(ev.locks).toEqual({ available: true, value: { rates: { pinHash: OLD, seenHash: NEW, seenAt: "2026-10-15T08:30:00.000Z", pinTools: null, seenTools: [{ name: "find_rate", description: "Finds.", inputSchema: null }] } } });
  });

  it("keeps a keeper outage and a database failure apart from 'missing' and 'not locked'", async () => {
    mocks.actor.mockResolvedValue("owner@example.com");
    mocks.keeper.mockRejectedValue(new Error("socket"));
    mocks.query.mockRejectedValue(new Error("column seen_hash does not exist"));
    expect(await getOutsideToolEvidence("agent-one")).toEqual({ keys: { available: false }, locks: { available: false } });
    mocks.actor.mockResolvedValue(null);
    expect((await getOutsideToolEvidence("agent-one")).keys).toEqual({ available: false });
  });

  it("shows the red badge only for a danger-zone tool whose description still matches", () => {
    const withDanger = { ...rates, tools: { ...rates.tools, allow: ["find_rate", "set_rate"], read: ["find_rate"], danger: [{ tool: "set_rate", by: "o", at: "2026-11-25T10:00:00Z", pin: "a".repeat(64) }] } } as typeof rates;
    expect(renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect tools={[withDanger]} dangerLive={{ [withDanger.name]: ["set_rate"] }} />)).toContain("Runs without asking: changes something");
    expect(renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect tools={[withDanger]} dangerLive={{}} />)).not.toContain("marked in red");
    expect(renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect tools={[withDanger]} dangerLive={{ [withDanger.name]: ["set_rate"] }} />)).toContain("One tool that changes something is marked in red");
    expect(renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect tools={[withDanger]} dangerLive={{}} />)).not.toContain("Runs without asking: changes something");
    expect(renderToStaticMarkup(<OutsideToolsSection agent="agent-one" inEffect tools={[withDanger]} />)).not.toContain("Runs without asking: changes something");
  });
});
