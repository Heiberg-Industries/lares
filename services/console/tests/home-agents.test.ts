import { describe, expect, it } from "vitest";
import { listAgentProblems, type HomeAgentDeps } from "../lib/home-agents";

const deps = (defs: { name: string; status: string }[], runtimes: Record<string, unknown>, started = ["ada"]): HomeAgentDeps => ({
  definitions: async () => defs,
  runtime: async (n) => { const r = runtimes[n]; if (r instanceof Error) throw r; return r as never; },
  registry: async () => started.map((name) => ({ name, displayName: name.toUpperCase(), startedAt: "2026-12-01T00:00:00Z" })),
});
const stopped = { pending: false, reason: null, running: false };

describe("listAgentProblems", () => {
  it("lists a stopped agent next to a working one, and leaves the working one out", async () => {
    const out = await listAgentProblems(true, deps(
      [{ name: "ada", status: "valid" }, { name: "bob", status: "valid" }], { ada: stopped, bob: { pending: false, reason: null, running: true, healthy: true } }));
    expect(out).toEqual([expect.objectContaining({ name: "ada", displayName: "ADA", reason: "it is stopped",
      button: "Start agent (applies saved definition)", href: "/settings/personality/ada/edit", ownerMustAct: false })]);
  });
  it("covers not started, changes waiting, refused, budget hold, starting and unreadable; skips retired and running", async () => {
    const out = await listAgentProblems(true, deps(
      [{ name: "a", status: "valid" }, { name: "b", status: "valid" }, { name: "c", status: "invalid" }, { name: "d", status: "valid" },
       { name: "e", status: "valid" }, { name: "f", status: "valid" }, { name: "g", status: "retired" }, { name: "h", status: "valid" }],
      { a: stopped, b: { pending: true, reason: null, running: true, healthy: true }, d: { pending: false, reason: "Native budget activation required", running: false },
        e: { pending: false, reason: null, running: true, healthy: false }, f: new Error("x"), h: { pending: false, reason: null, running: true, healthy: true } }, []));
    expect(out.map((p) => [p.name, p.reason])).toEqual([
      ["a", "it has not been started yet"], ["b", "saved changes have not been applied yet"], ["c", "its saved settings were refused"],
      ["d", "it is waiting for budget activation before it can start"], ["e", "it is starting and not answering yet"], ["f", "its state could not be read"]]);
  });
  it("also reports an agent the chat list offers when its container is stopped", async () => {
    const out = await listAgentProblems(true, deps([{ name: "ada", status: "valid" }], { ada: stopped }));
    expect(out.map((p) => p.name)).toEqual(["ada"]);
  });
  it("tells an admin the owner has to act, and links the overview", async () => {
    const [p] = await listAgentProblems(false, deps([{ name: "ada", status: "valid" }], { ada: stopped }));
    expect(p).toMatchObject({ ownerMustAct: true, href: "/settings/personality/ada" });
  });
  it("throws only when the definitions cannot be read", async () => {
    await expect(listAgentProblems(true, { ...deps([], {}), definitions: async () => { throw new Error("x"); } })).rejects.toThrow();
  });
});
