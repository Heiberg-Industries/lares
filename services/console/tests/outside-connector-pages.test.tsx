// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), add: vi.fn(), setTools: vi.fn(), declare: vi.fn(), lookUp: vi.fn(), review: vi.fn(), removeDecl: vi.fn(), check: vi.fn(), toToken: vi.fn(), setLevel: vi.fn(), putBack: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }) }));
vi.mock("../app/actions/outside-connectors", () => ({ addConnector: mocks.add, checkConnector: mocks.check, renameConnector: vi.fn(), removeConnector: vi.fn(), removeFromAgent: mocks.removeDecl, switchConnectorToToken: mocks.toToken }));
vi.mock("../app/actions/outside-connect", () => ({ connectSetTools: mocks.setTools, connectDeclare: mocks.declare, connectLookUpTools: mocks.lookUp, connectReviewAndStage: mocks.review, connectRemoveDeclaration: mocks.removeDecl,
  connectActivateCredential: vi.fn(), connectApplyAgent: vi.fn(), connectSetLevel: vi.fn(), connectSetLevels: mocks.setLevel, connectPutBack: mocks.putBack }));
import { AddConnectorForm } from "../components/AddConnectorForm";
import { ConnectorAccess } from "../components/ConnectorAccess";
import { ConnectorActions } from "../components/ConnectorActions";

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const agents = [{ name: "ada", displayName: "Ada" }, { name: "ben", displayName: "Ben" }];
const conn = { id: "00000000-0000-4000-8000-000000000001", slug: "rates", url: "https://tools.example.org/mcp", description: "", authKind: "token" as const };
const uses = [{ agent: "ada", displayName: "Ada", needsKey: true, tools: [{ name: "find_rate", kind: "read" as const }, { name: "set_rate", kind: "change" as const }] }];

describe("Add", () => {
  it("asks for name, address and authentication, saves, then opens the connector page with what it found", async () => {
    mocks.add.mockResolvedValue({ ok: true, id: "abc", authKind: "token", sentence: "Found the server. It asks for a token." });
    render(<AddConnectorForm />);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Rates" } });
    fireEvent.change(screen.getByLabelText(/^Server URL/), { target: { value: "https://tools.example.org/mcp" } });
    expect(screen.getByLabelText(/^Authentication/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/settings/connections/outside-tools/abc?found=token"));
    expect(mocks.add).toHaveBeenCalledWith({ name: "Rates", url: "https://tools.example.org/mcp", auth: "automatic" });
  });
  it("shows one message and Try again that continues with the saved connector", async () => {
    mocks.add.mockResolvedValueOnce({ ok: false, message: "That server answered with status 500.", id: "abc" }).mockResolvedValueOnce({ ok: true, id: "abc", authKind: "none", sentence: "x" });
    render(<AddConnectorForm />);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Rates" } });
    fireEvent.change(screen.getByLabelText(/^Server URL/), { target: { value: "https://tools.example.org/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("That server answered with status 500.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalled());
    expect(mocks.add).toHaveBeenLastCalledWith(expect.objectContaining({ existingId: "abc" }));
  });
  it("refuses an address that is not https before asking anyone", () => {
    render(<AddConnectorForm />);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Rates" } });
    fireEvent.change(screen.getByLabelText(/^Server URL/), { target: { value: "http://tools.example.org/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByRole("alert").textContent).toContain("https://");
    expect(mocks.add).not.toHaveBeenCalled();
  });
});

describe("the connector page", () => {
  it("lists each agent's tools with kind, and saves them in one press", async () => {
    mocks.setTools.mockResolvedValue({ ok: true, value: { conflicts: [], removed: [] } });
    const confirmedUses = [{ ...uses[0]!, tools: [{ ...uses[0]!.tools[0]!, level: { level: "private-lookup" as const, by: "o", at: "2026-12-01T00:00:00Z" } }, uses[0]!.tools[1]!] }];
    render(<ConnectorAccess conn={conn} uses={confirmedUses} allAgents={agents} canWiden keyLines={{ ada: "Needs a key: yes. Key kept in Lares." }} />);
    expect(screen.getByText("Looks things up")).toBeTruthy();
    expect(screen.getAllByText("Changes something").length).toBeGreaterThan(0);
    expect(screen.getByText("Needs a key: yes. Key kept in Lares.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save tools" }));
    await vi.waitFor(() => expect(mocks.setTools).toHaveBeenCalled());
    expect(mocks.setTools.mock.calls[0]![0]).toMatchObject({ agent: "ada", name: "rates", tools: [
      { name: "find_rate", allowed: true }, { name: "set_rate", allowed: true }] });
    // The page sends only what is allowed; it never sends a kind or a read list.
    expect(JSON.stringify(mocks.setTools.mock.calls[0]![0])).not.toContain("kind");
    await screen.findByText("Saved.");
  });
  it("offers Leave it out and Let Ada ask first when a tool that changes something meets read-only access, and asks again before widening", async () => {
    mocks.setTools.mockResolvedValueOnce({ ok: true, value: { conflicts: ["set_rate"], removed: [] } }).mockResolvedValueOnce({ ok: true, value: { conflicts: [], removed: [] } });
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Save tools" }));
    await screen.findByRole("button", { name: "Leave it out" });
    fireEvent.click(screen.getByRole("button", { name: "Let Ada ask first" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, let it ask first" }));
    await vi.waitFor(() => expect(mocks.setTools).toHaveBeenCalledTimes(2));
    expect(mocks.setTools.mock.calls[1]![0]).toMatchObject({ widen: true });
  });
  it("hides the widen choice from anyone who is not the owner", async () => {
    mocks.setTools.mockResolvedValue({ ok: true, value: { conflicts: ["set_rate"], removed: [] } });
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden={false} keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Save tools" }));
    await screen.findByRole("button", { name: "Leave it out" });
    expect(screen.queryByRole("button", { name: "Let Ada ask first" })).toBeNull();
  });
  it("offers a token field once, with the agents that do not have the connector yet, and Replace token for those that do", () => {
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} />);
    expect(screen.getByRole("button", { name: "Replace token" })).toBeTruthy();
    expect(screen.getByLabelText(/^Token/)).toBeTruthy();
    expect(screen.getByLabelText("Ben")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Find tools" })).toBeTruthy();
  });
  it("Give access to more does not keep the agents that were just added ticked", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: { conflicts: [] } });
    const none = { ...conn, authKind: "none" as const };
    const give = async (name: string) => {
      fireEvent.click(screen.getByLabelText(name));
      fireEvent.change(screen.getByLabelText(/^Tools the agents may use/), { target: { value: "find_rate" } });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fireEvent.click(await screen.findByRole("button", { name: "Give access" }));
      await screen.findByText(/^Done\./);
    };
    const { rerender } = render(<ConnectorAccess conn={none} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    await give("Ada");
    // The page refreshed: Ada has the connector now, so she is no longer in the list of agents to add.
    rerender(<ConnectorAccess conn={none} uses={[{ agent: "ada", displayName: "Ada", needsKey: false, tools: [{ name: "find_rate", kind: "change" }] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Give access to more" }));
    await give("Ben");
    expect(mocks.declare.mock.calls.map(c => (c[0] as { agent: string }).agent)).toEqual(["ada", "ben"]);
  });
  it("offers the token setup to agents that use the connector without a token once a check found it needs one", () => {
    const noToken = [{ agent: "ada", displayName: "Ada", needsKey: false, tools: [{ name: "find_rate", kind: "read" as const }] }];
    render(<ConnectorAccess conn={conn} uses={noToken} allAgents={agents} canWiden keyLines={{}} />);
    expect(screen.getByRole("heading", { name: "Set up the token" })).toBeTruthy();
    expect(screen.getByText(/Ada uses it without one/)).toBeTruthy();
    expect((screen.getByLabelText("Ada") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Ben") as HTMLInputElement).checked).toBe(false);
    expect(screen.getByLabelText(/^Token/)).toBeTruthy();
  });
  it("says that sign-in comes later and builds no form for a sign-in server", () => {
    render(<ConnectorAccess conn={{ ...conn, authKind: "signin" }} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    expect(screen.getByText(/Sign-in comes in a later release/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Token/)).toBeNull();
  });
  it("lets the owner say a sign-in server takes a token instead, and reloads the page into the token steps", async () => {
    mocks.toToken.mockResolvedValue({ ok: true, value: { authKind: "token", sentence: "Found the server. It asks for a token." } });
    render(<ConnectorAccess conn={{ ...conn, authKind: "signin" }} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Use a token instead" }));
    await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.toToken).toHaveBeenCalledWith(conn.id);
  });
  it("says so when switching to a token fails, and stays on the page", async () => {
    mocks.refresh.mockClear();
    mocks.toToken.mockResolvedValue({ ok: false, message: "Lares could not reach that server. Check the address, then try again." });
    render(<ConnectorAccess conn={{ ...conn, authKind: "signin" }} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Use a token instead" }));
    expect(await screen.findByText(/could not reach that server/)).toBeTruthy();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

const tools = [{ name: "find_rate", description: "Finds a rate.", inputSchema: { type: "object" }, readOnly: true as const }];
const looked = { ok: true, value: { identity: { accountId: "a" }, serverName: "Rates 1", tools } };

describe("tools that no agent may use now", () => {
  it("stay listed, off, so they can be switched on again", () => {
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} known={{ ada: ["find_rate", "set_rate", "gone_rate"] }} />);
    const sw = screen.getByLabelText("Ada may use gone_rate");
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.hasAttribute("disabled")).toBe(false);
  });
  it("cannot be switched on for an agent that never read their description", () => {
    const two = [...uses, { agent: "ben", displayName: "Ben", needsKey: true, tools: [{ name: "other_tool", kind: "read" as const }] }];
    render(<ConnectorAccess conn={conn} uses={two} allAgents={agents} canWiden keyLines={{}} />);
    expect(screen.getByLabelText("Ben may use find_rate").hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("Ada may use find_rate").hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByText(/has not read this tool/).length).toBeGreaterThan(0);
  });
});

describe("the token flows", () => {
  it("Cancel on the tool list takes back the temporary declaration on the first agent", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: {} }); mocks.lookUp.mockResolvedValue(looked); mocks.removeDecl.mockResolvedValue({ ok: true, value: { removed: true } });
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(mocks.removeDecl).toHaveBeenCalledWith({ agent: "ada", slug: "rates" }));
    await screen.findByRole("button", { name: "Find tools" });
  });
  it("keeps the form and says why when the temporary declaration cannot be taken back", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: {} }); mocks.lookUp.mockResolvedValue(looked); mocks.removeDecl.mockResolvedValue({ ok: false, message: "The agent is busy." });
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText(/could not be erased: The agent is busy/);
  });
  it("takes the temporary declaration back when the tool list cannot be read, before returning to the form", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: {} }); mocks.lookUp.mockResolvedValue({ ok: false, message: "The token was refused.", retryable: true }); mocks.removeDecl.mockResolvedValue({ ok: true, value: { removed: true } });
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText("The token was refused.");
    expect(mocks.removeDecl).toHaveBeenCalledTimes(1); // erases a stored token revision, then the declaration, in one action
    expect(mocks.removeDecl).toHaveBeenCalledWith({ agent: "ada", slug: "rates" });
  });
  it("says plainly when the stored token could not be erased after a failed look-up", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: {} }); mocks.lookUp.mockResolvedValue({ ok: false, message: "The token was refused.", retryable: true }); mocks.removeDecl.mockResolvedValue({ ok: false, message: "ada: could not erase" });
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/stored token and the temporary connection could not be erased either \(ada: could not erase\)/);
  });
  it("Start over after a failed step returns to the form instead of a blank section", async () => {
    mocks.declare.mockResolvedValueOnce({ ok: true, value: {} }).mockResolvedValueOnce({ ok: false, message: "The agent could not be updated.", retryable: true });
    mocks.lookUp.mockResolvedValue(looked);
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Give access" }));
    await screen.findByText("The agent could not be updated.");
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    await screen.findByRole("button", { name: "Find tools" });
    expect(mocks.refresh).toHaveBeenCalled();
  });
  it("Replace token shows the descriptions first, and records them only against what the owner read", async () => {
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: false, message: "The server now describes find_rate differently.", retryable: false });
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("Finds a rate.");
    expect(mocks.review).not.toHaveBeenCalled(); // nothing is accepted before the owner has read the text
    fireEvent.click(screen.getByRole("button", { name: "Accept these descriptions and replace the token" }));
    await screen.findByText(/differently/);
    expect(mocks.review).toHaveBeenCalledWith(expect.objectContaining({ seen: tools }));
  });
});

describe("Replace token confirms levels", () => {
  it("fills in each level, and accepting writes them through the owner-only level action", async () => {
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } });
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: [] } });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("Finds a rate.");
    const level = screen.getAllByLabelText("Level of find_rate").at(-1) as HTMLSelectElement; // the review's menu comes after the agent's own
    expect(level.value).toBe("private-lookup"); // the server marks it read-only
    fireEvent.click(screen.getByRole("button", { name: "Accept these descriptions and replace the token" }));
    await vi.waitFor(() => expect(mocks.setLevel).toHaveBeenCalledWith({ agent: "ada", name: "rates", levels: [{ tool: "find_rate", level: "private-lookup" }] }));
  });
});

describe("Replace token goes live last", () => {
  it("saves the shown levels before the token is activated, so a failed level save never leaves the new token and description in use", async () => {
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } });
    mocks.setLevel.mockResolvedValue({ ok: false, message: "The levels could not be changed.", retryable: false });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockClear(); actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("Finds a rate.");
    fireEvent.click(screen.getByRole("button", { name: "Accept these descriptions and replace the token" }));
    await screen.findByText(/levels could not be changed/);
    expect(mocks.setLevel).toHaveBeenCalled();
    expect(actions.connectActivateCredential).not.toHaveBeenCalled();
  });
  it("on success the levels are saved first and the token is activated after", async () => {
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } });
    const order: string[] = [];
    mocks.setLevel.mockImplementation(async () => { order.push("levels"); return { ok: true, value: { removed: [] } }; });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockImplementation(async () => { order.push("token"); return { ok: true, value: null }; }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("Finds a rate.");
    fireEvent.click(screen.getByRole("button", { name: "Accept these descriptions and replace the token" }));
    await vi.waitFor(() => expect(order).toEqual(["levels", "token"]));
  });
});

describe("Replace token keeps confirmed levels", () => {
  it("a Public lookup survives a routine token rotation, and a changed tool starts from the server mark", async () => {
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } });
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: [] } });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    const confirmed = [{ name: "find_rate", kind: "read" as const, marked: true, level: { level: "public-lookup" as const, by: "o", at: "2026-12-01T00:00:00Z" },
      accepted: { description: "Finds a rate.", inputSchema: { type: "object" }, readOnly: true as const } }];
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, tools: confirmed }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("1 unchanged");
    // An unchanged tool keeps its level and asks nothing.
    expect(screen.queryByText("Finds a rate.")).toBeNull();
    expect(screen.getAllByLabelText("Level of find_rate")).toHaveLength(1); // only the agent's own menu
    fireEvent.click(screen.getByRole("button", { name: "Accept these descriptions and replace the token" }));
    await vi.waitFor(() => expect(mocks.setLevel).toHaveBeenCalledWith({ agent: "ada", name: "rates", levels: [{ tool: "find_rate", level: "public-lookup" }] }));
  });
});

describe("Give access confirms levels in the same save as the access", () => {
  it("sends the confirmed level with the shown description in the one save, and never in a separate level step", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: { definitionHash: "h", accessRevision: 1, applied: true, previousTools: [], conflicts: [] } });
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Give access" }));
    await vi.waitFor(() => expect(actions.connectApplyAgent).toHaveBeenCalled());
    const full = mocks.declare.mock.calls.map(c => c[0] as { provisional: boolean; levels?: { tool: string; level: string; shown: { name: string } }[] }).find(c => !c.provisional)!;
    expect(full.levels).toEqual([expect.objectContaining({ tool: "find_rate", level: "private-lookup", shown: expect.objectContaining({ name: "find_rate" }) })]);
    expect(mocks.setLevel).not.toHaveBeenCalled();
  });
});

describe("Leave it out when every picked tool changes something", () => {
  const saved = (conflicts: string[], previousTools: string[] = []) => ({ ok: true, value: { definitionHash: "h", accessRevision: 1, applied: true, previousTools, conflicts } });
  async function tokenRun(agentList = [agents[0]!]) {
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } }); mocks.removeDecl.mockResolvedValue({ ok: true, value: null });
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={agentList} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Give access" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    return actions;
  }
  it("with a token: runs no further step, erases the token, and says nothing was given", async () => {
    mocks.declare.mockResolvedValueOnce(saved([])).mockResolvedValueOnce(saved(["find_rate"])).mockResolvedValue(saved([]));
    const actions = await tokenRun();
    await screen.findByText("Nothing was given to Ada: every tool you picked changes something.");
    expect(mocks.removeDecl).toHaveBeenCalledWith({ agent: "ada", slug: "rates" });
    expect(mocks.declare.mock.calls.at(-1)![0]).toMatchObject({ agent: "ada", provisional: true });
    expect(mocks.lookUp).toHaveBeenCalledTimes(1); // only the first look-up, before the choice
    expect(mocks.review).not.toHaveBeenCalled(); expect(actions.connectActivateCredential).not.toHaveBeenCalled(); expect(actions.connectApplyAgent).not.toHaveBeenCalled();
    expect(screen.queryByText(/can now use/)).toBeNull();
  });
  it("with a token: tells an agent that already had the connector it was removed", async () => {
    mocks.declare.mockResolvedValueOnce(saved([], ["old_tool"])).mockResolvedValueOnce(saved(["find_rate"], ["old_tool"])).mockResolvedValue(saved([]));
    await tokenRun();
    await screen.findByText(/Ada no longer has this connector.*existing connection was removed/);
    expect(screen.queryByText(/Nothing was given/)).toBeNull();
  });
  it("with a token: says the erase failed instead of success", async () => {
    mocks.declare.mockResolvedValueOnce(saved([])).mockResolvedValueOnce(saved(["find_rate"])).mockResolvedValue(saved([]));
    mocks.removeDecl.mockResolvedValue({ ok: false, message: "busy" });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn> };
    mocks.lookUp.mockResolvedValue(looked);
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Give access" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    await screen.findByText(/could not be erased/);
    expect(actions.connectActivateCredential).not.toHaveBeenCalled();
  });
  const busy = { ok: false, message: "The agent could not be updated.", retryable: true };
  it("with a token: a retry where the owner now lets the agent ask first finishes the setup", async () => {
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    // Look-up declaration, the conflict, the temporary declaration failing, then the same conflict again and the widened save.
    mocks.declare.mockResolvedValueOnce(saved([])).mockResolvedValueOnce(saved(["find_rate"])).mockResolvedValueOnce(busy).mockResolvedValueOnce(saved(["find_rate"])).mockResolvedValue(saved([]));
    await tokenRun();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    fireEvent.click(await screen.findByRole("button", { name: "Let Ada ask first" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, let it ask first" }));
    await screen.findByText(/Ada can now use 1 tool\./);
    expect(screen.queryByText(/Nothing was given/)).toBeNull();
    expect(actions.connectApplyAgent).toHaveBeenCalledWith({ agent: "ada" });
  });
  it("with a token: a retry still says an existing connection was removed", async () => {
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    mocks.lookUp.mockResolvedValue(looked); mocks.review.mockResolvedValue({ ok: true, value: { staged: true } }); mocks.removeDecl.mockResolvedValue({ ok: true, value: null });
    // Ada connects cleanly. Ben had a tool: the first attempt drops it, so the retried save no longer sees it.
    mocks.declare.mockResolvedValueOnce(saved([])).mockResolvedValueOnce(saved([])).mockResolvedValueOnce(saved(["find_rate"], ["old_tool"])).mockResolvedValueOnce(busy).mockResolvedValueOnce(saved(["find_rate"])).mockResolvedValue(saved([]));
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByLabelText("Ada")); fireEvent.click(screen.getByLabelText("Ben"));
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    fireEvent.click(screen.getByRole("button", { name: "Give access" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    await screen.findByText(/Ben no longer has this connector.*existing connection was removed/);
    expect(screen.queryByText(/Nothing was given/)).toBeNull();
  });
  it("without a token: reports nothing given, and the success line names only the agent that got something", async () => {
    const none = { ...conn, authKind: "none" as const };
    mocks.declare.mockResolvedValueOnce(saved(["find_rate"])).mockResolvedValueOnce(saved([]));
    render(<ConnectorAccess conn={none} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByLabelText("Ada")); fireEvent.click(screen.getByLabelText("Ben"));
    fireEvent.change(screen.getByLabelText(/^Tools the agents may use/), { target: { value: "find_rate" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Give access" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    await screen.findByText("Nothing was given to Ada: every tool you picked changes something.");
    expect(screen.getByText(/^Done\. Ben can now use 1 tool\./)).toBeTruthy();
    expect(mocks.removeDecl).not.toHaveBeenCalled();
  });
});

describe("a connector with no login", () => {
  it("offers no lookup choice, saves the connector once, and never calls the level action", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: { definitionHash: "h", accessRevision: 1, applied: true, previousTools: [], conflicts: [] } });
    render(<ConnectorAccess conn={{ ...conn, authKind: "none" }} uses={[]} allAgents={[agents[0]!]} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Tools the agents may use/), { target: { value: "find_rate" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText(/needs no login/);
    expect(screen.queryByLabelText("Level of find_rate")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Give access" }));
    await screen.findByText(/can now use 1 tool/);
    expect(mocks.declare).toHaveBeenCalledTimes(1);
    expect(mocks.setLevel).not.toHaveBeenCalled();
  });
});

describe("rename, check and remove", () => {
  it("refreshes the page when Check it works finds the server no longer needs a token", async () => {
    mocks.check.mockResolvedValue({ ok: true, value: { authKind: "none", sentence: "Found the server. It needs no login." } });
    render(<ConnectorActions id="abc" displayName="Rates" authKind="token" canRemove />);
    fireEvent.click(screen.getByRole("button", { name: "Check it works" }));
    await screen.findByText("Found the server. It needs no login.");
    expect(mocks.check).toHaveBeenCalledWith("abc"); // no Token override on a recheck
    expect(mocks.refresh).toHaveBeenCalled();
  });
  it("warns once that running agents restart before it removes anything", () => {
    render(<ConnectorActions id="abc" displayName="Rates" canRemove />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByText(/Running agents restart/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove connector" })).toBeTruthy();
  });
});

const lookup = (name: string, extra: Record<string, unknown> = {}) => ({ name, kind: "read" as const, marked: true, level: { level: "private-lookup" as const, by: "o", at: "2026-12-01T00:00:00Z" },
  accepted: { description: `${name} text`, inputSchema: { type: "object" }, readOnly: true as const }, ...extra });

describe("Setting several levels in one save", () => {
  it("collects every choice and sends them all in ONE save, with Set all to for the lot", async () => {
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: [] } });
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, tools: [lookup("find_rate"), lookup("list_rates")] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText("Set all tools to"), { target: { value: "public-lookup" } });
    fireEvent.click(screen.getByRole("button", { name: "Save levels (2)" }));
    await vi.waitFor(() => expect(mocks.setLevel).toHaveBeenCalledTimes(1));
    expect(mocks.setLevel).toHaveBeenCalledWith({ agent: "ada", name: "rates", levels: [{ tool: "find_rate", level: "public-lookup" }, { tool: "list_rates", level: "public-lookup" }] });
  });
  it("the badge follows the chosen level before it is saved, for a marked and an unmarked tool", () => {
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, tools: [lookup("find_rate"), { name: "set_rate", kind: "change" as const, marked: false, level: null }] }]} allAgents={agents} canWiden keyLines={{}} />);
    expect([...document.querySelectorAll(".lares-kind-badge")].map(b => b.textContent)).toEqual(["Looks things up", "Changes something"]);
    fireEvent.change(screen.getByLabelText("Level of find_rate"), { target: { value: "changes-something" } });
    fireEvent.change(screen.getByLabelText("Level of set_rate"), { target: { value: "private-lookup" } });
    // find_rate is now a change, set_rate a lookup: the badges swapped places.
    const badges = () => [...document.querySelectorAll(".lares-kind-badge")].map(b => `${b.textContent}`);
    expect(badges()).toEqual(["Changes something", "Looks things up"]);
  });
  it("warns before accepting an unmarked tool as a lookup, and saves nothing until the owner accepts", async () => {
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: [] } });
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, tools: [{ name: "set_rate", kind: "change" as const, marked: false, level: null }] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText("Level of set_rate"), { target: { value: "private-lookup" } });
    fireEvent.click(screen.getByRole("button", { name: "Save levels (1)" }));
    expect(mocks.setLevel).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Accept and save the levels" }));
    await vi.waitFor(() => expect(mocks.setLevel).toHaveBeenCalledTimes(1));
  });
  it("names the tools a read-only agent will lose before Save, and Put back restores them with their level", async () => {
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: ["find_rate"] } });
    mocks.putBack.mockResolvedValue({ ok: true, value: { restored: ["find_rate"] } });
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, readOnly: true, tools: [lookup("find_rate")] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText("Level of find_rate"), { target: { value: "changes-something" } });
    expect(screen.getByText(/Saving takes find_rate off Ada/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save levels (1)" }));
    fireEvent.click(await screen.findByRole("button", { name: "Put back find_rate for Ada" }));
    await vi.waitFor(() => expect(mocks.putBack).toHaveBeenCalledWith({ agent: "ada", name: "rates", tools: [expect.objectContaining({ tool: "find_rate", level: "private-lookup", shown: expect.objectContaining({ name: "find_rate", description: "find_rate text" }) })] }));
    await screen.findByText("Put back find_rate.");
  });
  it("keeps Put back, with the connection as it was, after the last tool left and the agent's section is gone", async () => {
    const before = { name: "rates", url: "https://rates.example/mcp", description: "Rates", tools: { allow: ["find_rate"] } };
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: ["find_rate"], before } });
    mocks.putBack.mockResolvedValue({ ok: true, value: { restored: ["find_rate"] } });
    const view = render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, readOnly: true, tools: [lookup("find_rate")] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.change(screen.getByLabelText("Level of find_rate"), { target: { value: "changes-something" } });
    fireEvent.click(screen.getByRole("button", { name: "Save levels (1)" }));
    await screen.findByRole("button", { name: "Put back find_rate for Ada" });
    // The page refreshes and the keeper no longer lists the connection for this agent.
    view.rerender(<ConnectorAccess conn={conn} uses={[]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Put back find_rate for Ada" }));
    await vi.waitFor(() => expect(mocks.putBack).toHaveBeenCalledWith(expect.objectContaining({ agent: "ada", before })));
  });
});

describe("Replace token asks only about new or changed tools", () => {
  const seen = [{ name: "find_rate", description: "find_rate text", inputSchema: { type: "object" }, readOnly: true as const }, { name: "list_rates", description: "A NEW description", inputSchema: { type: "object" }, readOnly: true as const }];
  it("folds the unchanged one, asks about the changed one, and names what a read-only agent loses", async () => {
    mocks.lookUp.mockResolvedValue({ ok: true, value: { identity: { accountId: "a" }, serverName: "Rates", tools: seen } });
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, readOnly: true, tools: [lookup("find_rate"), lookup("list_rates")] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("1 unchanged");
    expect(screen.getByText("A NEW description")).toBeTruthy();
    expect(screen.queryByText("find_rate text")).toBeNull();
    fireEvent.change(screen.getAllByLabelText("Level of list_rates").at(-1)!, { target: { value: "changes-something" } });
    expect(screen.getByText(/Saving takes list_rates off Ada/)).toBeTruthy();
  });
  it("keeps what the replacement took off and offers Put back", async () => {
    mocks.lookUp.mockResolvedValue({ ok: true, value: { identity: { accountId: "a" }, serverName: "Rates", tools: seen } });
    mocks.review.mockResolvedValue({ ok: true, value: { staged: true } });
    mocks.setLevel.mockResolvedValue({ ok: true, value: { removed: ["list_rates"] } });
    mocks.putBack.mockResolvedValue({ ok: true, value: { restored: ["list_rates"] } });
    const actions = await import("../app/actions/outside-connect") as unknown as { connectActivateCredential: ReturnType<typeof vi.fn>; connectApplyAgent: ReturnType<typeof vi.fn> };
    actions.connectActivateCredential.mockResolvedValue({ ok: true, value: null }); actions.connectApplyAgent.mockResolvedValue({ ok: true, value: null });
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, readOnly: true, tools: [lookup("find_rate"), lookup("list_rates")] }]} allAgents={agents} canWiden keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("1 unchanged");
    fireEvent.change(screen.getAllByLabelText("Level of list_rates").at(-1)!, { target: { value: "changes-something" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept these descriptions and replace the token" }));
    fireEvent.click(await screen.findByRole("button", { name: "Put back list_rates" }));
    await vi.waitFor(() => expect(mocks.putBack).toHaveBeenCalledWith({ agent: "ada", name: "rates", tools: [expect.objectContaining({ tool: "list_rates", level: "private-lookup" })] }));
  });
});

describe("an admin who is not the owner", () => {
  it("connect review shows a server-marked lookup as Changes something and never says the admin confirms levels", async () => {
    mocks.declare.mockResolvedValue({ ok: true, value: {} }); mocks.lookUp.mockResolvedValue(looked);
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[agents[0]!]} canWiden={false} keyLines={{}} />);
    fireEvent.change(screen.getByLabelText(/^Token/), { target: { value: "tok" } });
    fireEvent.click(screen.getByLabelText(/I allow Lares to send this token/));
    fireEvent.click(screen.getByRole("button", { name: "Find tools" }));
    await screen.findByText(/offers 1 tool/);
    expect(screen.getAllByText("Changes something").length).toBeGreaterThan(0);
    expect(screen.queryByText("Private lookup")).toBeNull();
    expect(screen.getByText("Asks for approval until the owner confirms.")).toBeTruthy();
    expect(screen.queryByText(/confirms what you see here/)).toBeNull();
  });
  it("Replace token review lists a new tool as Changes something and does not claim to confirm levels", async () => {
    mocks.lookUp.mockResolvedValue(looked);
    render(<ConnectorAccess conn={conn} uses={uses} allAgents={agents} canWiden={false} keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("Finds a rate.");
    expect(screen.getByText("Asks for approval until the owner confirms.")).toBeTruthy();
    expect(screen.queryByText(/also confirms the levels/)).toBeNull();
    expect(screen.getByText(/does not confirm any level/)).toBeTruthy();
  });
  it("Replace token names the tools a read-only agent loses, and keeps an unchanged tool's saved level", async () => {
    mocks.lookUp.mockResolvedValue({ ok: true, value: { identity: { accountId: "a" }, serverName: "Rates 1", tools: [...tools, { name: "list_rates", description: "Lists.", inputSchema: { type: "object" }, readOnly: true as const }] } });
    const lvl = { level: "private-lookup" as const, by: "o", at: "2026-12-01T00:00:00Z" };
    const saved = [
      { name: "find_rate", kind: "read" as const, marked: true, level: lvl, accepted: { description: "Finds a rate.", inputSchema: { type: "object" }, readOnly: true as const } },
      { name: "list_rates", kind: "read" as const, marked: true, level: lvl, accepted: { description: "Old text.", inputSchema: { type: "object" }, readOnly: true as const } },
    ];
    render(<ConnectorAccess conn={conn} uses={[{ ...uses[0]!, readOnly: true, tools: saved }]} allAgents={agents} canWiden={false} keyLines={{}} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
    fireEvent.change(screen.getByLabelText(/^New token/), { target: { value: "tok2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read the tools" }));
    await screen.findByText("Lists.");
    expect(screen.getByText("1 unchanged")).toBeTruthy();
    expect(screen.getByText(/Saving takes list_rates off Ada/)).toBeTruthy();
    expect(screen.queryByText(/Saving takes find_rate/)).toBeNull();
  });
  it("says no agent can be offered yet when saved agents have not started, and keeps the old line when all have it", () => {
    const { unmount } = render(<ConnectorAccess conn={conn} uses={[]} allAgents={[]} canWiden keyLines={{}} notStarted={1} />);
    expect(screen.getByText(/No agent can be given this connector yet.*sudo lares agent start <name>/)).toBeTruthy();
    expect(screen.queryByText("Every agent already has this connector.")).toBeNull();
    unmount();
    render(<ConnectorAccess conn={conn} uses={[]} allAgents={[]} canWiden keyLines={{}} />);
    expect(screen.getByText("Every agent already has this connector.")).toBeTruthy();
  });
});
