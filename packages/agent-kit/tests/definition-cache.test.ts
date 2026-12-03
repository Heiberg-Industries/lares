import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { quiet } from "./helpers/quiet-pool.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootDefinitionOrStop, UNUSABLE_DEFINITION_EXIT } from "../src/boot-definition.js";
import { lastValid, rememberValid, resolveDefinition } from "../src/definition-cache.js";
import { loadDefinition } from "../src/definition.js";

const sql = (f: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../services/box/sql", f), "utf8");

let c: StartedPostgreSqlContainer;
let pool: Pool;
beforeAll(async () => {
  c = await new PostgreSqlContainer("pgvector/pgvector:pg16").start();
  pool = quiet(new Pool({ connectionString: c.getConnectionUri() }));
  await pool.query(sql("001_baseline.sql"));
  await pool.query("ALTER TABLE agent_definitions ADD COLUMN access_hash text");
}, 120_000);
afterAll(async () => {
  await pool?.end();
  await c?.stop();
});

const GOOD = {
  name: "bookkeeper", display: "Bookkeeper", model: "lares-utility", persona: "agent/instructions.md",
  role: "chief-of-staff", grants: [{ capability: "gmail", scope: "write-with-confirm" }], autonomy: { gmail: "gated" },
};
const ROLE = "I keep the books.\n";

function folder(agentJson: unknown, duties = "", voice = "Dry.\n"): string {
  const d = mkdtempSync(join(tmpdir(), "defn-"));
  writeFileSync(join(d, "agent.json"), typeof agentJson === "string" ? agentJson : JSON.stringify(agentJson));
  writeFileSync(join(d, "voice.md"), voice);
  if (duties) writeFileSync(join(d, "duties.md"), duties);
  return d;
}

// The agent's identity is always an INPUT (`agentName`) — never inferred from the folder's
// content, which may be exactly what's broken. Defaults to "bookkeeper" to match GOOD.name;
// individual tests override it where they deliberately mount a different agent's folder.
const opts = (dir: string, agentName = "bookkeeper", onInvalid?: (a: string, r: string) => void) =>
  ({ serviceDir: "/nowhere", roleMd: ROLE, deployedTools: [], pool, env: { LARES_DEFINITION_DIR: dir }, agentName, onInvalid });

describe("resolveDefinition", () => {
  it("uses a valid folder and remembers it", async () => {
    const r = await resolveDefinition(opts(folder(GOOD, "Books.\n")));
    expect(r.usedFallback).toBe(false);
    expect(r.loaded.dutiesMd).toBe("Books.\n");
    expect((await lastValid(pool, "bookkeeper"))?.dutiesMd).toBe("Books.\n");
  });

  it("falls back to the last valid one when the folder stops parsing, and says why", async () => {
    await rememberValid(pool, await loadDefinition({ serviceDir: "/nowhere", env: { LARES_DEFINITION_DIR: folder(GOOD, "Books.\n") } }));
    const reasons: string[] = [];
    const r = await resolveDefinition({ ...opts(folder("{ not json"), "bookkeeper", (_a, why) => reasons.push(why)), });
    expect(r.usedFallback).toBe(true);
    expect(r.loaded.dutiesMd).toBe("Books.\n");
    expect(r.reason).toMatch(/not valid JSON/);
    expect(reasons).toHaveLength(1);
  });

  it("falls back when the folder parses but does not VALIDATE", async () => {
    // Own agent name, own seed row: this test must not ride on an earlier test's write to the
    // shared container: relying on the default "bookkeeper" would depend on an earlier test
    // having already remembered it.
    const agentName = "modelbad";
    await rememberValid(pool, await loadDefinition({
      serviceDir: "/nowhere",
      env: { LARES_DEFINITION_DIR: folder({ ...GOOD, name: agentName }, "Modelbad's duties.\n") },
    }));
    const bad = folder({ ...GOOD, name: agentName, model: "claude-opus-5" });
    const r = await resolveDefinition(opts(bad, agentName));
    expect(r.usedFallback).toBe(true);
    expect(r.reason).toMatch(/model-alias/);
    expect(r.loaded.dutiesMd).toBe("Modelbad's duties.\n");
  });

  it("records the invalid status so the console can show it", async () => {
    // Same finding: this used to read back the PREVIOUS test's write to 'bookkeeper'. It now
    // performs its own seed, its own invalid resolve, and its own read — under its own agent
    // name — so the whole cause-and-effect lives inside this one test.
    const agentName = "statuscheck";
    await rememberValid(pool, await loadDefinition({
      serviceDir: "/nowhere",
      env: { LARES_DEFINITION_DIR: folder({ ...GOOD, name: agentName }) },
    }));
    const bad = folder({ ...GOOD, name: agentName, model: "claude-opus-5" });
    await resolveDefinition(opts(bad, agentName));
    const { rows } = await pool.query("SELECT status, status_reason FROM agent_definitions WHERE name = $1", [agentName]);
    expect(rows[0].status).toBe("invalid");
    expect(rows[0].status_reason).toMatch(/model-alias/);
  });

  it("THROWS when the folder is invalid and there is no last valid one — never a half-configured agent", async () => {
    await expect(resolveDefinition({ ...opts(folder({ ...GOOD, name: "stranger", model: "gpt-5" }), "stranger") }))
      .rejects.toThrow(/model-alias/);
  });

  // Identity must not be inferred from the broken file itself: that would only pass because an
  // EARLIER test in the same file had left a process-lifetime memo behind. This test is self-contained — it
  // remembers its own "bookkeeper" row and passes `agentName` explicitly — is the point: run with
  // `vitest run tests/definition-cache.test.ts -t "stops parsing"` and it must still pass alone.

  it("refuses a definition that names a different agent than the one this folder is mounted for, and falls back", async () => {
    await rememberValid(pool, await loadDefinition({ serviceDir: "/nowhere", env: { LARES_DEFINITION_DIR: folder({ ...GOOD, name: "traveler" }, "traveler's duties.\n") } }));
    const reasons: string[] = [];
    // This folder's own agent.json says "the chief of staff" — but it is mounted (agentName) for "traveler".
    const wrongFolder = folder({ ...GOOD, name: "coordinator" });
    const r = await resolveDefinition(opts(wrongFolder, "traveler", (_a, why) => reasons.push(why)));
    expect(r.usedFallback).toBe(true);
    expect(r.loaded.dutiesMd).toBe("traveler's duties.\n");
    expect(r.reason).toMatch(/declares agent "coordinator".*mounted for "traveler"/s);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/declares agent "coordinator".*mounted for "traveler"/s);
  });

  it("throws on a broken folder with no remembered row for THAT agent — the fail-closed branch, exercised", async () => {
    // A brand-new agent name never remembered in this suite: the fallback lookup must come back
    // empty, and the function must throw rather than boot on nothing.
    await expect(resolveDefinition(opts(folder("{ not json"), "never-seen-before")))
      .rejects.toThrow(/no last valid one to fall back to/);
  });

  // the remembered row passed the rules of the engine that stored it, not necessarily
  // today's. An older installation's rows can be old-style (`brain`, `atlas`, `memory`): run on,
  // they gave an agent with no note or fact tools that failed to describe itself every turn.
  // Through a variable, as in the keeper's tests: this is old DATA, which one-name.test.ts's
  // tripwire is not about.
  const RETIRED = "brain";
  it("does not run on a remembered row that fails today's rules — it throws with both reasons", async () => {
    const agentName = "oldstyle";
    const old = { ...GOOD, name: agentName, grants: [{ capability: RETIRED, scope: "read" }], autonomy: {} };
    // Written as the old engine stored it: straight into the table, never through today's checks.
    await pool.query(
      `INSERT INTO agent_definitions (name, definition, duties, voice, hash, status, valid_at, checked_at)
       VALUES ($1, $2::jsonb, '', 'Dry.\n', 'oldhash', 'valid', now(), now())`,
      [agentName, JSON.stringify(old)],
    );
    const reasons: string[] = [];
    const err = await resolveDefinition(opts(folder("{ not json"), agentName, (_a, why) => reasons.push(why)))
      .then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toMatch(/not valid JSON/);
    expect(err?.message).toMatch(/last valid one.*no longer passes.*brain/s);
    expect(reasons).toHaveLength(0);
    const { rows } = await pool.query("SELECT status, status_reason FROM agent_definitions WHERE name = $1", [agentName]);
    expect(rows[0].status).toBe("invalid");
    expect(rows[0].status_reason).toMatch(/not valid JSON.*brain/s);
  });

  it("stops at boot on an old-style remembered row instead of starting degraded", async () => {
    const agentName = "oldstyle-boot";
    const old = { ...GOOD, name: agentName, grants: [{ capability: RETIRED, scope: "read" }], autonomy: {} };
    await pool.query(
      `INSERT INTO agent_definitions (name, definition, duties, voice, hash, status, valid_at, checked_at)
       VALUES ($1, $2::jsonb, '', 'Dry.\n', 'oldhash', 'valid', now(), now())`,
      [agentName, JSON.stringify(old)],
    );
    let code: number | null = null;
    const original = console.error;
    console.error = () => {};
    try {
      await bootDefinitionOrStop(() => resolveDefinition(opts(folder("{ not json"), agentName)), (c): never => {
        code = c;
        throw new Error("stopped");
      }).catch(() => {});
    } finally {
      console.error = original;
    }
    expect(code).toBe(UNUSABLE_DEFINITION_EXIT);
  });

  // Two tools under one name is not a mistake in one definition's text: no definition can pass
  // on that role, the remembered one included, so there is nothing safe to run on.
  it("does not start on a role where a tool file and the pool share a name", async () => {
    const agentName = "twonames";
    const dir = folder({ ...GOOD, name: agentName }, "Books.\n");
    await rememberValid(pool, await loadDefinition({ serviceDir: "/nowhere", env: { LARES_DEFINITION_DIR: dir } }));
    const clean = { authored: ["public_doc"], catalogue: ["gmail_send"] };
    expect((await resolveDefinition({ ...opts(dir, agentName), toolSources: clean })).usedFallback).toBe(false);
    const err = await resolveDefinition({ ...opts(dir, agentName), toolSources: { authored: ["gmail_send"], catalogue: ["gmail_send"] } })
      .then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toMatch(/tool-names.*"gmail_send".*is taken twice/s);
    expect(err?.message).toMatch(/so is the last valid one/);
  });

  it("does not consult the database at all when LARES_DEFINITION_DIR is unset", async () => {
    const svc = new URL("../../../services/creative", import.meta.url).pathname;
    const r = await resolveDefinition({ serviceDir: svc, roleMd: ROLE, deployedTools: [], agentName: "creative", pool: undefined, env: {} });
    expect(r.usedFallback).toBe(false);
    expect(r.loaded.source).toBe("service");
  });
});

// the fail-closed throw above must reach the process, not a log line. Each role's
// instrumentation awaits `bootDefinitionOrStop(() => thisAgent(BOOT))` before its port opens.
describe("bootDefinitionOrStop", () => {
  class Stopped extends Error { constructor(readonly code: number) { super(`stopped ${code}`); } }
  const stop = (code: number): never => { throw new Stopped(code); };

  it("stops with EX_CONFIG when the folder is broken and there is no last valid one", async () => {
    const said: string[] = [];
    const original = console.error;
    console.error = (line: string) => { said.push(line); };
    try {
      const err = await bootDefinitionOrStop(() => resolveDefinition(opts(folder("{ not json"), "never-booted")), stop)
        .then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(Stopped);
      expect((err as Stopped).code).toBe(UNUSABLE_DEFINITION_EXIT);
      expect(UNUSABLE_DEFINITION_EXIT).toBe(78);
    } finally {
      console.error = original;
    }
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^\[definition\] this agent has no usable definition, so it is not starting: .*no last valid one to fall back to/s);
  });

  it("starts on the last valid one when there is one — a fallback is not a stop", async () => {
    await rememberValid(pool, await loadDefinition({ serviceDir: "/nowhere", env: { LARES_DEFINITION_DIR: folder({ ...GOOD, name: "fallback-boot" }) } }));
    const r = await bootDefinitionOrStop(() => resolveDefinition(opts(folder("{ not json"), "fallback-boot")), stop);
    expect(r.usedFallback).toBe(true);
  });

  it("stops on a synchronous throw from the resolver too", async () => {
    const err = await bootDefinitionOrStop(() => { throw new Error("no role template"); }, stop).then(() => null, (e: unknown) => e);
    expect((err as Stopped).code).toBe(78);
  });
});
