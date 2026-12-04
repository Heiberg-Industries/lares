// The file the keeper boots from, rendered from the same release the installer was
// given, with every possible first role bound to the real owner.
//
// THE SCHEMA THIS PARSES AGAINST IS THE KEEPER'S OWN, AND IT IS `configSchema`, NOT
// `lifecycleSchema`. An earlier version of this test asserted only that `lifecycleSchema.parse(...)`
// did not throw — which would have passed on a file `loadKeeperConfig` refuses to boot from:
// `/etc/lares/keeper.json` is a `.strict()` object with eleven more required top-level fields
// (mode, project, dir, files, agentsDir, retiredDir, secretsDir, rolesDir, templatesDir,
// backupDir, db) and `lifecycle` as an OPTIONAL nested one. So this writes the rendered object
// to a real file and hands it to `loadKeeperConfig`, the function the keeper container itself
// calls at startup. Nothing here runs Docker, reaches a network, or names a real registry,
// domain or person.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKeeperConfig } from "../../keeper/lib/config.js";
import { main as renderConfigCommand } from "../bin/render-keeper-config.js";
import { renderKeeperConfig, decideNotionSlot, AGENTS_COMPOSE_FILE, deriveKeeperAddress, keeperAddressFor } from "../lib/keeper-config.js";
import { keeperConfigDifferences, parseProvenanceRecord } from "../lib/doctor-parity.js";
import type { KeeperConfigOptions } from "../lib/keeper-config.js";
import type { ReleaseManifest } from "../lib/release-manifest.js";

const D = (n: string) => `example.invalid/lares-${n}@sha256:${"a".repeat(64)}`;
const here = dirname(fileURLToPath(import.meta.url));
const MAINTENANCE_CUSTODY = join(here, "..", "ops", "maintenance-custody.py");
const originalMaintenanceTesting = process.env.LARES_MAINTENANCE_TESTING;

/** Every image this configuration names, and nothing else. `lares-egress-proxy` and
 *  `lares-firewall-helper` are their OWN keys: `compose.lares-keeper.yaml` names
 *  `LARES_KEEPER_IMAGE` and `LARES_SQUID_IMAGE` as two separate variables, and
 *  `services/keeper/lib/docker.ts` runs `firewallImage` with `--entrypoint nft` — three
 *  different images, three manifest keys, matching the three images CI publishes
 *  (lares-keeper, lares-egress-proxy, lares-firewall-helper). */
const MANIFEST: ReleaseManifest = {
  release: "2026-10-01",
  images: {
    db: D("db"),
    console: D("console"),
    "lares-gateway": D("gateway"),
    caddy: D("caddy"),
    "lares-keeper": D("keeper"),
    "lares-egress-proxy": D("egress-proxy"),
    "lares-firewall-helper": D("firewall-helper"),
    "chief-of-staff": D("chief-of-staff"),
    creative: D("creative"),
  },
  migrations: { box: "001_baseline.sql" },
  breaking: [],
};

/** The real defaults the installer uses (`lares_app`, `lares_state`),
 *  and an owner fixture that names nobody. */
const OPTS: KeeperConfigOptions = {
  project: "lares",
  network: "lares-network",
  subnet: "172.30.0.0/24",
  maintenanceAdmission: { hostDirectory: "/var/lib/lares-maintenance/admission", installationId: "11111111-1111-4111-8111-111111111111", epoch: 7 },
  proxyAddress: "172.30.0.250",
  dir: "/srv/lares",
  agentsDir: "/srv/lares/agents",
  retiredDir: "/srv/lares/retired",
  backupDir: "/srv/lares/backup",
  egressDir: "/srv/lares/egress",
  secretsDir: "/etc/lares/secrets",
  pgDatabase: "lares_state",
  gatewayUrl: "http://lares-gateway:4000",
  ownerId: "fixture-owner",
  publicDoorOrigin: "https://lares.example.com",
};

const dirs: string[] = [];
beforeEach(() => { process.env.LARES_MAINTENANCE_TESTING = "1"; });
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalMaintenanceTesting === undefined) delete process.env.LARES_MAINTENANCE_TESTING;
  else process.env.LARES_MAINTENANCE_TESTING = originalMaintenanceTesting;
});

function createPreparedPrefix(parent: string): string {
  const prefixPath = join(parent, "maintenance-prefix");
  mkdirSync(prefixPath);
  const prefix = realpathSync(prefixPath);
  execFileSync("python3", [MAINTENANCE_CUSTODY, "prepare-fresh", prefix, OPTS.subnet, "--confirm-fresh"], {
    env: { ...process.env, LARES_MAINTENANCE_TESTING: "1" },
  });
  return prefix;
}

/** Writes the rendered object exactly as `install.sh` will, and reads it back through the
 *  keeper's own loader — the one function whose refusal is a keeper that does not boot. */
function loadAsKeeperWould(config: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "lares-keeper-config-"));
  dirs.push(dir);
  const file = join(dir, "keeper.json");
  writeFileSync(file, JSON.stringify(config));
  return loadKeeperConfig(file);
}

describe("the optional Notion sync service", () => {
  it("takes its image from the release's sync-jobs digest and its own compose file, and loads as the keeper would", () => {
    const withSync: ReleaseManifest = { ...MANIFEST, images: { ...MANIFEST.images, "sync-jobs": D("sync-jobs") } };
    const config = renderKeeperConfig(withSync, OPTS);
    expect(config.lifecycle!.services).toEqual({ composeFile: "/srv/lares/compose.lares-services.yaml", notionSyncImage: D("sync-jobs") });
    expect(loadAsKeeperWould(config).lifecycle!.services!.notionSyncImage).toBe(D("sync-jobs"));
    expect(config.files).toEqual([AGENTS_COMPOSE_FILE]);
  });
  it("offers nothing when the release names no sync-jobs image, and never invents one", () => {
    expect(renderKeeperConfig(MANIFEST, OPTS).lifecycle!.services).toBeUndefined();
  });
});

describe("fresh install settings", () => {
  it("writes the public door origin the keeper reads", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    expect(config.lifecycle!.maintenanceAdmission).toEqual(OPTS.maintenanceAdmission);
    expect(config.publicDoorOrigin).toBe("https://lares.example.com");
    expect(config.designatedOwnerId).toBe(OPTS.ownerId);
    expect(config.vaultConsoleSigningKeyFile).toBe("/etc/lares/secrets/console-vault-signing-key");
    expect(config.modelPurposeConsoleSigningKeyFile).toBeUndefined();
    expect(loadAsKeeperWould(config).publicDoorOrigin).toBe("https://lares.example.com");
  });

  it("preserves a separately configured model-purpose signer path", () => {
    const config = renderKeeperConfig(MANIFEST, { ...OPTS, modelPurposeConsoleSigningKeyFile: "/etc/lares/secrets/console-model-purpose-signing-key", modelPurposeRuntimeDir: "/run/lares/model-purpose" });
    expect(config.modelPurposeConsoleSigningKeyFile).toBe("/etc/lares/secrets/console-model-purpose-signing-key");
    expect(config.modelPurposeRuntimeDir).toBe("/run/lares/model-purpose");
    expect(loadAsKeeperWould(config).modelPurposeConsoleSigningKeyFile).toBe(config.modelPurposeConsoleSigningKeyFile);
  });

  it("turns schedules on by default and keeps an earlier value", () => {
    expect(renderKeeperConfig(MANIFEST, OPTS).lifecycle!.runtime.schedulesLive).toBe(true);
    expect(renderKeeperConfig(MANIFEST, { ...OPTS, previousSchedulesLive: false }).lifecycle!.runtime.schedulesLive).toBe(false);
    expect(renderKeeperConfig(MANIFEST, { ...OPTS, previousSchedulesLive: true }).lifecycle!.runtime.schedulesLive).toBe(true);
  });

  it("hands the owner's time zone to both roles, and nothing when it is unknown", () => {
    const withTz = renderKeeperConfig(MANIFEST, { ...OPTS, ownerHomeTz: "Europe/Berlin" }).lifecycle!.defaultBindings!;
    expect(withTz["chief-of-staff"]!.environment).toEqual({ OWNER_HOME_TZ: "Europe/Berlin" });
    expect(withTz.creative!.environment).toEqual({ OWNER_HOME_TZ: "Europe/Berlin" });
    expect(() => loadAsKeeperWould(renderKeeperConfig(MANIFEST, { ...OPTS, ownerHomeTz: "Europe/Berlin" }))).not.toThrow();
    expect(renderKeeperConfig(MANIFEST, OPTS).lifecycle!.defaultBindings!.creative!.environment).toEqual({});
  });

  it("the command keeps a schedules value an earlier keeper.json held, and writes origin and zone", () => {
    const f = mkdtempSync(join(tmpdir(), "keeper-rerun-")); dirs.push(f);
    const prefixPath = join(f, "prefix"); mkdirSync(prefixPath);
    const prefix = realpathSync(prefixPath);
    const previousTesting = process.env.LARES_MAINTENANCE_TESTING;
    process.env.LARES_MAINTENANCE_TESTING = "1";
    try {
    execFileSync("python3", [MAINTENANCE_CUSTODY, "prepare-fresh", prefix, OPTS.subnet, "--confirm-fresh"]);
    const release = join(f, "release.json");
    writeFileSync(release, JSON.stringify(MANIFEST));
    const out = join(f, "keeper.json.partial"), env = join(f, "keeper.env"), live = join(f, "keeper.json");
    const args = [release, out, env, live, "lares", "/srv/lares", "/srv/lares/agents", "/srv/lares/retired", "/srv/lares/backup", "/srv/lares/egress", "/etc/lares/secrets", "/run/lares", "/run/lares-host", "lares-network", "172.30.0.0/24", "172.30.0.250", "http://lares-gateway:4000", "lares_state", "fixture-owner", "owner@example.invalid", "lares.example.com", "Europe/Berlin", prefix, ""];
    expect(renderConfigCommand(args, () => {})).toBe(0);
    const first = JSON.parse(readFileSync(out, "utf8"));
    expect(first.publicDoorOrigin).toBe("https://lares.example.com");
    expect(first.lifecycle.runtime.schedulesLive).toBe(true);
    expect(first.budgetNative).toBeUndefined();
    expect(first.gatewayBudget).toBeUndefined();
    first.lifecycle.runtime.schedulesLive = false;
    writeFileSync(live, JSON.stringify(first));
    expect(renderConfigCommand(args, () => {})).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8")).lifecycle.runtime.schedulesLive).toBe(false);
    } finally {
      if (previousTesting === undefined) delete process.env.LARES_MAINTENANCE_TESTING;
      else process.env.LARES_MAINTENANCE_TESTING = previousTesting;
    }
  });
});

describe("the deadline calendar", () => {
  const CALENDAR = "/srv/lares/installation/deadline-calendar.json";

  it("is not bound at all when no calendar file is given", () => {
    const chief = renderKeeperConfig(MANIFEST, OPTS).lifecycle!.defaultBindings!["chief-of-staff"]!;
    expect(chief.environment).toEqual({});
    expect(chief.mounts).toEqual([]);
  });

  it("gives the chief of staff a read-only mount and the setting that names it, and passes the keeper's own check", () => {
    const config = renderKeeperConfig(MANIFEST, { ...OPTS, deadlineCalendarFile: CALENDAR });
    const bindings = config.lifecycle!.defaultBindings!;
    expect(bindings["chief-of-staff"]!.mounts).toEqual([{ source: CALENDAR, target: CALENDAR, readOnly: true }]);
    expect(bindings["chief-of-staff"]!.environment).toEqual({ DEADLINE_CALENDAR_FILE: CALENDAR });
    expect(() => loadAsKeeperWould(config)).not.toThrow();
  });

  it("never gives the creative agent the calendar", () => {
    const config = renderKeeperConfig(MANIFEST, { ...OPTS, deadlineCalendarFile: CALENDAR });
    const creative = config.lifecycle!.defaultBindings!.creative!;
    expect(creative.environment).toEqual({});
    expect(creative.mounts).toEqual([]);
  });
});

describe("the generated keeper configuration", () => {
  it("is one the keeper's own loader accepts, not merely a lifecycle block", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    expect(config.designatedOwnerId).toBe(OPTS.ownerId);
    expect(() => loadAsKeeperWould(config)).not.toThrow();
    // Survives the round trip unchanged: nothing in it is defaulted in by the schema.
    expect(loadAsKeeperWould(config)).toEqual(config);
  });

  it("refuses a role default stored under a different role key", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    config.lifecycle!.defaultBindings!.creative!.role = "chief-of-staff";
    expect(() => loadAsKeeperWould(config)).toThrow(/keeper: invalid configuration in .*lifecycle\.defaultBindings\.creative/);
  });

  it("binds an arbitrary first-agent name to the real owner and shared route password by role", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    expect(config.lifecycle!.bindings).toBeUndefined();
    expect(Object.keys(config.lifecycle!.defaultBindings!)).toEqual([
      "chief-of-staff",
      "creative",
    ]);
    // The owner travels as `ownerId`, NOT as an environment override: `AGENT_OWNER_USER_ID` is
    // outside `environmentKeys`, and services/keeper/tests/runtime-bindings.test.ts already
    // asserts that a binding trying to set it is refused.
    for (const binding of Object.values(config.lifecycle!.defaultBindings!)) {
      expect(binding!.ownerId).toBe("fixture-owner");
      expect(binding!.environment).toEqual({});
      // The keeper mounts `${agentsDir}/${name}:/definition:ro` itself (compose-agents.ts), so
      // no definition folder is carried here.
      expect(binding!.mounts).toEqual([]);
    }
    expect(config.lifecycle!.defaultBindings!["chief-of-staff"]!.secrets).toEqual({
      EVE_ROUTE_PASSWORD_FILE: "/etc/lares/secrets/eve-route-password",
    });
    expect(config.lifecycle!.defaultBindings!.creative!.secrets).toEqual({
      EVE_ROUTE_PASSWORD_FILE: "/etc/lares/secrets/eve-route-password",
    });
    expect(config.secretsDir).toBe("/srv/lares/secrets");
  });

  it("gives the keeper the admin credential used to mint a key for any first-agent name", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    expect(config.lifecycle!.runtime.gatewayKeys).toEqual({});
    expect(config.lifecycle!.runtime.gatewayMasterKeyFile)
      .toBe("/etc/lares/secrets/gateway-master-key");
  });

  it("takes every image from the manifest, never a literal default", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    const lifecycle = config.lifecycle!;
    expect(lifecycle.imageByRole).toEqual({
      "chief-of-staff": D("chief-of-staff"),
        creative: D("creative"),
    });
    expect(lifecycle.squidImage).toBe(D("egress-proxy"));
    expect(lifecycle.firewallImage).toBe(D("firewall-helper"));
  });

  it("refuses by name when the manifest names no image for something it needs", () => {
    for (const missing of [
      "chief-of-staff",
      "creative",
      "lares-egress-proxy",
      "lares-firewall-helper",
    ]) {
      const images = { ...MANIFEST.images };
      delete images[missing];
      expect(() => renderKeeperConfig({ ...MANIFEST, images }, OPTS)).toThrow(
        new RegExp(`no image for "${missing}"`),
      );
    }
  });

  it("points both databases at the internal service name, not the loopback-published port", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    expect(config.db).toEqual({host:"db",port:5432,database:"lares_state",user:"lares_app",passwordFile:"/etc/lares/secrets/database-password"});
    expect(config.lifecycle!.adminDb).toMatchObject({database:"postgres",user:"lares_workflow_provisioner",passwordFile:"/etc/lares/secrets/workflow-provisioner-password"});
    expect(config.lifecycle!.workflowOwner).toBe("lares_workflow_owner");
    expect(config.lifecycle!.runtime.databaseUrl).toBe("postgres://lares_app@db:5432/lares_state");
    expect(config.lifecycle!.runtime.workflowServer).toBe("postgres://lares_workflow@db:5432/");
    expect(config.lifecycle!.runtime.workflowPasswordFile).toBe("/etc/lares/secrets/workflow-password");
  });

  it("loads outside custody settings while preserving the installer's intentional app/runtime password path",()=>{
    const outside={db:{host:'db',port:5432,database:'lares_state',user:'lares_outside_custody',passwordFile:'/etc/lares/secrets/outside-custody-database-password'},
      keyFile:'/var/lib/lares/outside-custody/key',keyFingerprint:'a'.repeat(64),routeConsumerName:'outside-bridge'} as const;
    const consumer={name:'outside-bridge',address:'172.30.0.10',hosts:['api.example.invalid']};
    const config=renderKeeperConfig(MANIFEST,{...OPTS,previousOutsideCustody:outside,previousOutsideRouteConsumer:consumer});
    expect(config.db.passwordFile).toBe(config.lifecycle!.runtime.passwordFile);
    expect(loadAsKeeperWould(config).outsideCustody).toEqual(outside);
  });

  it("writes the keeper's own address with or without outside custody, and an outside route shares it", () => {
    const without = renderKeeperConfig(MANIFEST, OPTS);
    expect(without.outsideCustody).toBeUndefined();
    expect(without.keeperAddress).toBe("172.30.0.249");
    expect(loadAsKeeperWould(without).keeperAddress).toBe("172.30.0.249");
    const withCustody = renderKeeperConfig(MANIFEST, { ...OPTS, newOutsideKeyFingerprint: "b".repeat(64) });
    expect(withCustody.keeperAddress).toBe(withCustody.lifecycle!.egress.legacyConsumers[0]!.address);
    expect(loadAsKeeperWould(withCustody).keeperAddress).toBe("172.30.0.249");
  });

  describe("outside custody on a first install and on an update", () => {
    const fingerprint = "b".repeat(64);
    const prepared = { ...OPTS, newOutsideKeyFingerprint: fingerprint };

    it("a fresh install gets a custody block bound to the prepared key and a route of its own with no hosts", () => {
      const config = renderKeeperConfig(MANIFEST, prepared);
      expect(config.outsideCustody).toEqual({
        db: { host: "db", port: 5432, database: "lares_state", user: "lares_outside_custody", passwordFile: "/etc/lares/secrets/outside-custody-database-password" },
        keyFile: "/var/lib/lares/outside-custody/key", keyFingerprint: fingerprint, routeConsumerName: "outside-route",
      });
      // The proxy is .250 in this fixture; the keeper (and so the route's source) sits just below it.
      expect(config.lifecycle!.egress.legacyConsumers).toEqual([{ name: "outside-route", address: "172.30.0.249", hosts: [] }]);
      expect(config.lifecycle!.reservedAddresses).toContain("172.30.0.249");
      expect(loadAsKeeperWould(config).outsideCustody).toEqual(config.outsideCustody);
    });

    it("an update of an install with none of it gets the same, once", () => {
      const first = renderKeeperConfig(MANIFEST, prepared);
      expect(first.outsideCustody?.keyFingerprint).toBe(fingerprint);
      // The next run finds the block in keeper.json and carries it unchanged; a fingerprint offered again is ignored.
      const again = renderKeeperConfig(MANIFEST, { ...OPTS, newOutsideKeyFingerprint: "c".repeat(64),
        previousOutsideCustody: first.outsideCustody!, previousOutsideRouteConsumer: first.lifecycle!.egress.legacyConsumers[0]! });
      expect(again.outsideCustody).toEqual(first.outsideCustody);
      expect(again.lifecycle!.egress.legacyConsumers).toEqual(first.lifecycle!.egress.legacyConsumers);
    });

    it("an install that already has custody keeps its own route, address and hosts", () => {
      const outside = { db: { host: "db", port: 5432, database: "lares_state", user: "lares_outside_custody" as const, passwordFile: "/etc/lares/secrets/outside-custody-database-password" },
        keyFile: "/var/lib/lares/outside-custody/key" as const, keyFingerprint: "a".repeat(64), routeConsumerName: "outside-bridge" };
      const consumer = { name: "outside-bridge", address: "172.30.0.10", hosts: ["api.example.invalid"] };
      const config = renderKeeperConfig(MANIFEST, { ...OPTS, previousOutsideCustody: outside, previousOutsideRouteConsumer: consumer });
      expect(config.lifecycle!.egress.legacyConsumers).toEqual([consumer]);
      expect(keeperAddressFor(config, OPTS.proxyAddress)).toBe("172.30.0.10");
    });

    it("refuses partial state: a route with no custody block, a mismatched block, or a bad fingerprint", () => {
      const consumer = { name: "outside-route", address: "172.30.0.249", hosts: [] };
      expect(() => renderKeeperConfig(MANIFEST, { ...prepared, previousOutsideRouteConsumer: consumer })).toThrow(/operator recovery/);
      const good = renderKeeperConfig(MANIFEST, prepared);
      expect(() => renderKeeperConfig(MANIFEST, { ...OPTS, previousOutsideCustody: good.outsideCustody! })).toThrow(/operator recovery/);
      expect(() => renderKeeperConfig(MANIFEST, { ...OPTS, newOutsideKeyFingerprint: "not-a-hash" })).toThrow(/fingerprint/);
    });

    it("without a prepared key nothing outside is rendered, and the keeper address is still reserved", () => {
      const config = renderKeeperConfig(MANIFEST, OPTS);
      expect(config.outsideCustody).toBeUndefined();
      expect(config.lifecycle!.egress.legacyConsumers).toEqual([]);
      expect(keeperAddressFor(config, OPTS.proxyAddress)).toBe("172.30.0.249");
    });

    it("derives the keeper address just below the proxy and refuses every address it must not use", () => {
      expect(deriveKeeperAddress("172.30.0.254", "172.30.0.0/24")).toBe("172.30.0.253");
      // The proxy at network+2 would put the keeper on Docker's gateway: refused, with advice.
      expect(() => deriveKeeperAddress("172.30.0.2", "172.30.0.0/24")).toThrow(/Put the proxy higher/);
      expect(() => deriveKeeperAddress("172.30.0.3", "172.30.0.0/24")).not.toThrow();
      expect(() => deriveKeeperAddress("172.30.0.1", "172.30.0.0/24")).toThrow(/Put the proxy higher/);
      // The last address (broadcast) and an address outside the subnet are refused.
      expect(() => deriveKeeperAddress("172.30.0.255", "172.30.0.0/24")).toThrow(/Put the proxy higher/);
      expect(() => deriveKeeperAddress("10.0.0.250", "172.30.0.0/24")).toThrow(/Put the proxy higher/);
      // An address already reserved is refused.
      expect(() => deriveKeeperAddress("172.30.0.254", "172.30.0.0/24", ["172.30.0.253"])).toThrow(/already reserved/);
    });
  });

  it("writes the agents' compose file inside the one directory the keeper container mounts", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    // `compose.lares-keeper.yaml` mounts ${LARES_ROOT} at the SAME absolute path and nothing
    // else of the host, so a compose file the keeper writes anywhere outside that root is a
    // file it cannot write. `dir` + `files` (docker.ts:8) and `composeFile` (docker.ts:47) are
    // two readings of the same file and must agree.
    expect(config.dir).toBe("/srv/lares");
    expect(config.files).toEqual([AGENTS_COMPOSE_FILE]);
    expect(config.lifecycle!.composeFile).toBe(join("/srv/lares", AGENTS_COMPOSE_FILE));
  });

  it("names the network the stack actually created, and reserves the proxy's address", () => {
    const config = renderKeeperConfig(MANIFEST, OPTS);
    // `docker.ts`'s inventory runs a LITERAL `docker network inspect <network>`, and the stack renderer made
    // renderStackCompose emit the network's own `name:`, so this string is the created network.
    expect(config.lifecycle!.network).toBe("lares-network");
    // The proxy's address and the keeper's own, just below it.
    expect(config.lifecycle!.reservedAddresses).toEqual(["172.30.0.250", "172.30.0.249"]);
    expect(config.lifecycle!.egress.internalNetworks).toEqual(["172.30.0.0/24"]);
  });
});

it("prepares the Notion slot on a fresh install without adopting an external token", () => {
  const config = renderKeeperConfig(MANIFEST, { ...OPTS, credentialAdministrator: "owner@example.invalid" });
  expect(loadAsKeeperWould(config).credentials).toEqual({
    administrator: "owner@example.invalid", slot: "notion:shared", binding: "NOTION_TOKEN_FILE",
    prepared: true, inventoryComplete: true, retainedConsumers: [],
  });
  expect(config.secretsDir).toBe("/srv/lares/secrets");
  expect(Object.values(config.lifecycle!.defaultBindings!).every(b => !b!.secrets.NOTION_TOKEN_FILE)).toBe(true);
  expect(renderKeeperConfig(MANIFEST, OPTS).credentials!.administrator).toBeUndefined();
});

it("renderer rejects ambiguous or malformed administrator emails before writing files", () => {
  for (const administrator of ["a..b@example.com", ".a@example.com", "one@example.invalid,two@example.invalid", ""]) {
    const f=mkdtempSync(join(tmpdir(),"keeper-admin-render-"));dirs.push(f);
    const out=join(f,"keeper.json"),env=join(f,"keeper.env");
    const prefix=createPreparedPrefix(f);
    const args=[join(f,"missing-release.json"),out,env,out,"lares","/srv/lares","/srv/lares/agents","/srv/lares/retired","/srv/lares/backup","/srv/lares/egress","/etc/lares/secrets","/run/lares","/run/lares-host","lares-network","172.30.0.0/24","172.30.0.250","http://lares-gateway:4000","lares_state","fixture-owner",administrator,"lares.example.com","Europe/Berlin",prefix,""];
    const messages:string[]=[];
    expect(renderConfigCommand(args,message=>messages.push(message))).toBe(1);
    expect(messages).toEqual(["Configure one credential administrator email; nothing was written"]);
    // The unreadable release would throw if validation happened after writing began.
  }
});

describe('optional prepared financial custody',()=>{
  const binding={directory:'/var/lib/lares/budget-financial',db:{host:'db',port:5432,database:'lares_state',user:'lares_financial',passwordFile:'/etc/lares/secrets/financial-database-password'}} as const;
  const native={directory:'/var/lib/lares/budget-native',reviewedPolicyFile:'/etc/lares/native-policy.json'} as const;
  const gateway={serviceKeyFile:'/etc/lares/secrets/gateway-budget-service-key'} as const;
  it('starts unbound and preserves only an explicitly supplied prior binding',()=>{
    expect(renderKeeperConfig(MANIFEST,OPTS).budgetFinancial).toBeUndefined();
    const config=renderKeeperConfig(MANIFEST,{...OPTS,previousBudgetFinancial:binding});
    expect(config.budgetFinancial).toEqual(binding);expect(loadAsKeeperWould(config).budgetFinancial).toEqual(binding);
  });
  it('preserves prepared binding across a real renderer rerun and refuses invalid prior binding before writing',()=>{
    const f=mkdtempSync(join(tmpdir(),'keeper-financial-rerun-'));dirs.push(f);
    const release=join(f,'release.json'),out=join(f,'keeper.partial'),env=join(f,'keeper.env'),live=join(f,'keeper.json');
    const prefix=createPreparedPrefix(f);
    writeFileSync(release,JSON.stringify(MANIFEST));
    const args=[release,out,env,live,'lares','/srv/lares','/srv/lares/agents','/srv/lares/retired','/srv/lares/backup','/srv/lares/egress','/etc/lares/secrets','/run/lares','/run/lares-host','lares-network','172.30.0.0/24','172.30.0.250','http://lares-gateway:4000','lares_state','fixture-owner','owner@example.invalid','lares.example.com','',prefix,""];
    writeFileSync(live,JSON.stringify({...renderKeeperConfig(MANIFEST,OPTS),budgetFinancial:binding}));
    expect(renderConfigCommand(args,()=>{})).toBe(0);expect(JSON.parse(readFileSync(out,'utf8')).budgetFinancial).toEqual(binding);
    const before=readFileSync(out),beforeEnv=readFileSync(env);
    for(const budgetFinancial of [null,{directory:'/etc/lares/budget-financial'},{...binding,reset:true},{directory:binding.directory}]){
      writeFileSync(live,JSON.stringify({...renderKeeperConfig(MANIFEST,OPTS),budgetFinancial}));
      expect(()=>renderConfigCommand(args,()=>{})).toThrow();expect(readFileSync(out)).toEqual(before);expect(readFileSync(env)).toEqual(beforeEnv);
    }
  });
  it('preserves exact native and gateway bindings in the pure renderer and keeper schema',()=>{
    const config=renderKeeperConfig(MANIFEST,{...OPTS,previousBudgetFinancial:binding,previousBudgetNative:native,previousGatewayBudget:gateway});
    expect(config.budgetFinancial).toEqual(binding);
    expect(config.budgetNative).toEqual(native);
    expect(config.gatewayBudget).toEqual(gateway);
    expect(loadAsKeeperWould(config)).toMatchObject({budgetFinancial:binding,budgetNative:native,gatewayBudget:gateway});
    expect(JSON.stringify(config.lifecycle!.runtime)).not.toContain(gateway.serviceKeyFile);
    const fresh=renderKeeperConfig(MANIFEST,OPTS);
    expect(fresh.budgetNative).toBeUndefined();
    expect(fresh.gatewayBudget).toBeUndefined();
    expect(()=>renderKeeperConfig(MANIFEST,{...OPTS,previousBudgetNative:native})).toThrow('no prepared financial custody binding');
  });
  it('preserves both bindings across CLI reruns and refuses malformed or inconsistent fields before either write',()=>{
    const f=mkdtempSync(join(tmpdir(),'keeper-custody-rerun-'));dirs.push(f);
    const release=join(f,'release.json'),out=join(f,'keeper.partial'),env=join(f,'keeper.env'),live=join(f,'keeper.json');
    const prefix=createPreparedPrefix(f);
    writeFileSync(release,JSON.stringify(MANIFEST));
    const args=[release,out,env,live,'lares','/srv/lares','/srv/lares/agents','/srv/lares/retired','/srv/lares/backup','/srv/lares/egress','/etc/lares/secrets','/run/lares','/run/lares-host','lares-network','172.30.0.0/24','172.30.0.250','http://lares-gateway:4000','lares_state','fixture-owner','owner@example.invalid','lares.example.com','',prefix,""];
    const first={...renderKeeperConfig(MANIFEST,OPTS),budgetFinancial:binding,budgetNative:native,gatewayBudget:gateway};
    writeFileSync(live,JSON.stringify(first));
    expect(renderConfigCommand(args,()=>{})).toBe(0);
    expect(JSON.parse(readFileSync(out,'utf8'))).toMatchObject({budgetFinancial:binding,budgetNative:native,gatewayBudget:gateway});
    // Budget setup bound the keeper to these files. A re-render keeps the four lines.
    expect(readFileSync(env,'utf8')).toContain(`LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE=${gateway.serviceKeyFile}`);
    expect(readFileSync(env,'utf8')).toContain(`LARES_NATIVE_POLICY_TARGET=${native.reviewedPolicyFile}`);
    const beforeOut=readFileSync(out),beforeEnv=readFileSync(env);
    const invalids=[
      {...first,budgetNative:null},
      {...first,budgetNative:{...native,extra:true}},
      {...first,budgetNative:{directory:'/etc/lares/budget-native'}},
      {...first,gatewayBudget:null},
      {...first,gatewayBudget:{serviceKeyFile:gateway.serviceKeyFile,extra:true}},
      {...first,gatewayBudget:{serviceKeyFile:'relative/key'}},
      {...first,budgetFinancial:undefined},
    ];
    for(const prior of invalids){
      writeFileSync(live,JSON.stringify(prior));
      expect(()=>renderConfigCommand(args,()=>{})).toThrow();
      expect(readFileSync(out)).toEqual(beforeOut);
      expect(readFileSync(env)).toEqual(beforeEnv);
    }
  });
});

describe("an installer re-run keeps agent settings set by hand in keeper.json", () => {
  function runner() {
    const f = mkdtempSync(join(tmpdir(), "keeper-hand-set-")); dirs.push(f);
    const prefix = createPreparedPrefix(f);
    const release = join(f, "release.json");
    writeFileSync(release, JSON.stringify(MANIFEST));
    const out = join(f, "keeper.json.partial"), env = join(f, "keeper.env"), live = join(f, "keeper.json");
    // A root that exists on this machine so the deadline calendar can be a plain file.
    const root = join(f, "srv"); mkdirSync(join(root, "installation"), { recursive: true });
    const args = (tz: string) => [release, out, env, live, "lares", root, "/srv/lares/agents", "/srv/lares/retired", "/srv/lares/backup", "/srv/lares/egress", "/etc/lares/secrets", "/run/lares", "/run/lares-host", "lares-network", "172.30.0.0/24", "172.30.0.250", "http://lares-gateway:4000", "lares_state", "fixture-owner", "owner@example.invalid", "lares.example.com", tz, prefix, ""];
    const render = (tz = "Europe/Berlin") => {
      const lines: string[] = [], said: string[] = [];
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => { lines.push(String(s)); return true; });
      try { expect(renderConfigCommand(args(tz), m => said.push(m))).toBe(0); } finally { spy.mockRestore(); }
      return { config: JSON.parse(readFileSync(out, "utf8")), stderr: lines.join(""), stdout: said.join("\n") };
    };
    const install = (c: unknown) => writeFileSync(live, JSON.stringify(c));
    return { render, install, root, sidecar: `${out}.rendered` };
  }
  const chief = (c: any) => c.lifecycle.defaultBindings["chief-of-staff"];

  it("carries a hand-set key and the mount it depends on, and the installer's own keys take the new value", () => {
    const r = runner();
    const first = r.render("Europe/Berlin").config;
    chief(first).environment.CRM_BRANDS = '[{"id":"EXAMPLE_BRAND","description":"x"}]';
    chief(first).environment.VAULT_PATH = "/srv/vault";
    chief(first).environment.OWNER_HOME_TZ = "Asia/Tokyo";
    chief(first).mounts.push({ source: "/srv/vault-host", target: "/srv/vault", readOnly: false });
    first.lifecycle.defaultBindings.creative.environment.STUDIO_MODEL = "studio-x";
    r.install(first);
    const again = r.render("Europe/Berlin").config;
    expect(chief(again).environment).toEqual({ OWNER_HOME_TZ: "Europe/Berlin", CRM_BRANDS: '[{"id":"EXAMPLE_BRAND","description":"x"}]', VAULT_PATH: "/srv/vault" });
    expect(chief(again).mounts).toEqual([{ source: "/srv/vault-host", target: "/srv/vault", readOnly: false }]);
    expect(again.lifecycle.defaultBindings.creative.environment).toEqual({ OWNER_HOME_TZ: "Europe/Berlin", STUDIO_MODEL: "studio-x" });
    expect(() => loadAsKeeperWould(again)).not.toThrow();
  });

  it("removes the deadline calendar key and mount when the installer no longer sets it", () => {
    const r = runner();
    const calendarPath = join(r.root, "installation", "deadline-calendar.json");
    writeFileSync(calendarPath, "{}");
    const first = r.render().config;
    expect(chief(first).environment.DEADLINE_CALENDAR_FILE).toBeDefined();
    expect(chief(first).mounts).toHaveLength(1);
    r.install(first);
    rmSync(calendarPath);
    const again = r.render().config;
    expect(chief(again).environment.DEADLINE_CALENDAR_FILE).toBeUndefined();
    expect(chief(again).mounts).toEqual([]);
  });

  describe("the Notion key slot across installer runs", () => {
    const slot = (c: { credentials?: unknown }) => c.credentials as { prepared: boolean; inventoryComplete: boolean; retainedConsumers: unknown[] };
    const unprepared = (c: { credentials?: unknown }) => { Object.assign(slot(c), { prepared: false, inventoryComplete: false }); };

    it("keeps a prepared slot prepared on a re-run", () => {
      const r = runner();
      const first = r.render().config;
      expect(slot(first)).toMatchObject({ prepared: true, inventoryComplete: true });
      r.install(first);
      expect(slot(r.render().config)).toMatchObject({ prepared: true, inventoryComplete: true });
    });

    it("prepares an existing install that was left unprepared and has no other Notion user", () => {
      const r = runner();
      const first = r.render().config;
      unprepared(first);
      r.install(first);
      const { config, stdout } = r.render();
      expect(slot(config)).toMatchObject({ prepared: true, inventoryComplete: true, retainedConsumers: [] });
      expect(stdout).not.toContain("left unprepared");
    });

    it("never switches a prepared slot back, and keeps what an administrator recorded", () => {
      const r = runner();
      const first = r.render().config;
      Object.assign(slot(first), { inventoryComplete: false, retainedConsumers: [{ name: "old-sync", category: "unmanaged-service" }] });
      r.install(first);
      expect(slot(r.render().config)).toMatchObject({ prepared: true, inventoryComplete: false, retainedConsumers: [{ name: "old-sync", category: "unmanaged-service" }] });
    });

    it("leaves the slot alone, with a line saying why, when another Notion user exists", () => {
      const cases: [string, (c: any) => void, string][] = [
        ["a service outside the engine reaches Notion", c => { c.lifecycle.egress.legacyConsumers = [{ name: "old-sync", hosts: ["api.notion.com"] }]; }, "outside the engine"],
        ["a service reaches a Notion sub-domain", c => { c.lifecycle.egress.legacyConsumers = [{ name: "old-sync", hosts: ["www.notion.so"] }]; }, "outside the engine"],
        ["an agent has its own key file", c => { c.lifecycle.defaultBindings["chief-of-staff"].secrets.NOTION_TOKEN_FILE = "/etc/lares/secrets/notion-token"; }, "its own Notion key file"],
        ["an administrator recorded consumers", c => { c.credentials.retainedConsumers = [{ name: "x-svc", category: "external-binding" }]; }, "recorded services"],
        ["an older per-agent-image install", c => { c.mode = "overlay"; }, "not set up by the current installer"],
      ];
      for (const [name, change, why] of cases) {
        const r = runner();
        const first = r.render().config as any;
        unprepared(first);
        change(first);
        r.install(first);
        const { config, stdout } = r.render();
        expect(slot(config), name).toMatchObject({ prepared: false, inventoryComplete: false });
        expect(stdout, name).toContain(why);
      }
    });

    it("decides from the evidence alone", () => {
      expect(decideNotionSlot(undefined)).toMatchObject({ prepared: true, inventoryComplete: true });
      expect(decideNotionSlot({ legacyConsumerHosts: [], bindingSecretKeys: [] })).toMatchObject({ prepared: false });
    });
  });

  it("drops an invalid previous value with one line naming the key and never the value", () => {
    const r = runner();
    const first = r.render().config;
    chief(first).environment.LARES_ARTICLE_AREA = "sideways-secretish";
    chief(first).environment.KARAKEEP_URL = "http://not-https.example.com";
    chief(first).environment.ATLAS_PATH = "/srv/no-mount-covers-this";
    chief(first).environment.TASTE_ROOT = "/srv/old";
    chief(first).environment.COMMERCIAL_BRANDS = '["EXAMPLE_BRAND"]';
    r.install(first);
    const { config, stderr } = r.render();
    expect(chief(config).environment).toEqual({ OWNER_HOME_TZ: "Europe/Berlin", COMMERCIAL_BRANDS: '["EXAMPLE_BRAND"]' });
    for (const key of ["LARES_ARTICLE_AREA", "KARAKEEP_URL", "ATLAS_PATH"]) expect(stderr).toContain(key);
    expect(stderr).not.toContain("sideways-secretish");
    expect(stderr).not.toContain("not-https");
    expect(stderr).not.toContain("no-mount-covers-this");
  });

  it("never takes secrets, ownerId or role from the previous file", () => {
    const r = runner();
    const first = r.render().config;
    chief(first).secrets = { EVE_ROUTE_PASSWORD_FILE: "/elsewhere/pw" };
    chief(first).ownerId = "someone-else";
    r.install(first);
    const again = chief(r.render().config);
    expect(again.secrets).toEqual({ EVE_ROUTE_PASSWORD_FILE: "/etc/lares/secrets/eve-route-password" });
    expect(again.ownerId).toBe("fixture-owner");
    expect(again.role).toBe("chief-of-staff");
  });

  it("a first install has nothing extra, and re-running with nothing hand-set changes nothing", () => {
    const r = runner();
    const { config } = r.render();
    expect(chief(config).environment).toEqual({ OWNER_HOME_TZ: "Europe/Berlin" });
    expect(chief(config).mounts).toEqual([]);
    r.install(config);
    expect(r.render().config).toEqual(config);
  });

  it("records what the installer itself rendered, apart from what a re-run carried over, for lares doctor", () => {
    const r = runner();
    const first = r.render().config;
    const record = () => parseProvenanceRecord(readFileSync(r.sidecar, "utf8"))!;
    expect(record()).not.toBeNull();
    expect(keeperConfigDifferences(first, record())).toEqual([]);
    chief(first).environment.VAULT_PATH = "/srv/vault/secret-looking-path";
    chief(first).mounts.push({ source: "/srv/vault-host", target: "/srv/vault", readOnly: false });
    r.install(first);
    const { config: again, stderr } = r.render();
    expect(stderr).toBe("");
    expect(chief(again).environment.VAULT_PATH).toBe("/srv/vault/secret-looking-path");
    expect(keeperConfigDifferences(again, record())).toEqual([
      "lifecycle.defaultBindings.chief-of-staff.environment.VAULT_PATH",
      "lifecycle.defaultBindings.chief-of-staff.mounts[0]",
    ]);
    expect(readFileSync(r.sidecar, "utf8")).not.toContain("secret-looking-path");
  });

  it("does not carry a per-agent bindings group today (reported, not fixed in this change)", () => {
    const r = runner();
    const first = r.render().config;
    first.lifecycle.bindings = { assistant: { role: "chief-of-staff", environment: { STUDIO_MODEL: "m" }, mounts: [], secrets: {} } };
    r.install(first);
    expect(r.render().config.lifecycle.bindings).toBeUndefined();
  });
});
