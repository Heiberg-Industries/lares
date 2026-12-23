// The doctor must say whether the read-only login can really sign in, not only that the role exists.
// The host tries a real sign-in (ops/lares) and hands the doctor one word; these tests cover what the
// doctor does with it. The login's own grants are checked in database-privileges.test.ts.
import { describe, it, expect, vi } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("../lib/database-privileges.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/database-privileges.js")>()),
  diagnosticLoginState: vi.fn(async () => "ok"),
}));

import { runDoctor, type CheckResult } from "../lib/doctor.js";
import { parseArgs } from "../bin/doctor.js";

const SQL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "sql");
const db = { async query() { return { rows: [], rowCount: 0 }; } };
const find = (rs: CheckResult[], id: string) => rs.find((r) => r.id === id)!;
const diagnostic = async (diagnosticConnect?: "ok" | "failed" | "skipped") =>
  find(await runDoctor({ db, ledgerDb: db, env: {}, sqlDir: SQL_DIR, now: new Date(), installed: true, ...(diagnosticConnect ? { diagnosticConnect } : {}) }), "diagnostic");

describe("lares doctor: the read-only login signs in", () => {
  it("fails, and says to update, when the role is right but the database refuses its sign-in", async () => {
    const result = await diagnostic("failed");
    expect(result.state).toBe("fail");
    expect(result.say).toContain("refused to let it sign in");
    expect(result.fix).toContain("lares update");
  });

  it("says a real sign-in worked, or that none was tried", async () => {
    expect(await diagnostic("ok")).toMatchObject({ state: "ok", say: expect.stringContaining("A real sign-in with it worked.") });
    expect(await diagnostic("skipped")).toMatchObject({ state: "ok", say: expect.stringContaining("was not tried") });
    expect(await diagnostic()).toMatchObject({ state: "ok", say: expect.stringContaining("was not tried") });
  });

  it("reads the host's one-word result from --diagnostic-connect and refuses anything else", () => {
    expect(parseArgs(["--diagnostic-connect", "failed"]).diagnosticConnect).toBe("failed");
    expect(parseArgs([]).diagnosticConnect).toBeUndefined();
    expect(() => parseArgs(["--diagnostic-connect", "maybe"])).toThrow(/ok", "failed" or "skipped/);
  });
});

describe("lares doctor: the agent stores' permissions", () => {
  const stores = async (agentStores?: Parameters<typeof runDoctor>[0]["agentStores"], installed = true) =>
    find(await runDoctor({ db, ledgerDb: db, env: {}, sqlDir: SQL_DIR, now: new Date(), installed, ...(agentStores ? { agentStores } : {}) }), "agent-stores");

  it("is ok when every store passed, and says how many", async () => {
    const result = await stores([{ agent: "alpha", ok: true }, { agent: "beta", ok: true }]);
    expect(result.state).toBe("ok");
    expect(result.say).toContain("(2)");
  });

  it("fails and names the agent whose store did not pass", async () => {
    const result = await stores([{ agent: "alpha", ok: true }, { agent: "beta", ok: false, reason: "missing a grant" }]);
    expect(result.state).toBe("fail");
    expect(result.say).toContain("beta (missing a grant)");
    expect(result.say).not.toContain("alpha");
    expect(result.fix).toContain("lares update");
  });

  it("is unknown, not ok, when the stores could not be looked at", async () => {
    expect((await stores()).state).toBe("unknown");
  });

  it("does not run on a checkout, which has no agent stores", async () => {
    const rs = await runDoctor({ db, env: {}, sqlDir: SQL_DIR, now: new Date() });
    expect(rs.find((r) => r.id === "agent-stores")).toBeUndefined();
  });

  it("reads the credential file flag", () => {
    expect(parseArgs(["--workflow-password-file", "/x/y"]).workflowPasswordFile).toBe("/x/y");
  });
});

describe("lares doctor: the server helper", () => {
  const helper = async (hostHelper?: Parameters<typeof runDoctor>[0]["hostHelper"], installed = true) =>
    (await runDoctor({ db, ledgerDb: db, env: {}, sqlDir: SQL_DIR, now: new Date(), installed, ...(hostHelper ? { hostHelper } : {}) })).find((r) => r.id === "host-helper");

  it("says it is on, or that it is not and how to turn it on", async () => {
    expect(await helper("on")).toMatchObject({ state: "ok", fix: null });
    expect(await helper("off")).toMatchObject({ state: "warn", fix: "sudo lares host-helper enable" });
    expect(await helper("no-systemd")).toMatchObject({ state: "warn", say: expect.stringContaining("systemd"), fix: expect.stringContaining("sudo lares host-helper enable") });
    expect(await helper("not-mounted")).toMatchObject({ state: "warn", say: expect.stringContaining("keeper cannot reach it"), fix: expect.stringContaining("lares update") });
    expect(await helper()).toMatchObject({ state: "unknown" });
    expect(await helper("off", false)).toBeUndefined();
  });

  it("never says the console replaces the main AI key", async () => {
    for (const state of ["on", "off", "not-mounted", "no-systemd"] as const) {
      expect((await helper(state))!.say).not.toMatch(/main AI key|and AI keys/);
    }
  });

  it("reads the host's one word from --host-helper and refuses anything else", () => {
    expect(parseArgs(["--host-helper", "off"]).hostHelper).toBe("off");
    expect(() => parseArgs(["--host-helper", "maybe"])).toThrow(/--host-helper must be/);
  });
});
