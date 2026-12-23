// The keeper is configured and started from the same
// release, with any first-agent name and role bound to the real owner.
//
// WHY ITS OWN FILE, and not more cases in tests/install-stack.test.ts. That file covers the stack step, and
// its whole fixture is a release naming the FOUR images the stack needs; every case in it
// reads or asserts against that shape. This step needs three more (`lares-keeper`,
// `lares-egress-proxy`, `lares-firewall-helper`) plus the three role images, and its cases run
// the installer all the way through the database and the owner rather than stopping at the
// database setup. Widening that fixture to carry ten images would change what every one of its
// cases is testing; a second file with its own release keeps each one honest.
//
// SAME DISCIPLINE AS install-stack.test.ts: every host command is a logging stub on PATH,
// `pnpm` hands only the box's own renderers to the real pnpm so the release is read and the
// files written by the REAL lib/keeper-config.ts, and every write lands in a temp --prefix. No
// Docker, no network, no server.
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { keeperConfigDifferences, parseProvenanceRecord } from "../lib/doctor-parity.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync, statSync, realpathSync,
  symlinkSync, unlinkSync, linkSync, cpSync, readdirSync, lstatSync, renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { ENGINE_IMAGE, engineDockerPrelude } from "./helpers/engine-docker.js";

const here = dirname(fileURLToPath(import.meta.url));
// Each case launches the real renderer twice through a shell fixture. CI runs
// this suite alongside other packages, so allow for process startup contention.
vi.setConfig({ testTimeout: 20_000 });
const SCRIPT = join(here, "..", "ops", "install.sh");
const KEEPER_VAULT_ROOTS = join(here, "..", "ops", "keeper-vault-roots.py");
const COMMITTED_KEEPER_COMPOSE = join(here, "..", "compose.lares-keeper.yaml");
const COMMITTED_KEEPER_VAULT_COMPOSE = join(here, "..", "compose.lares-keeper-vault.yaml");
const MAINTENANCE_CUSTODY = join(here, "..", "ops", "maintenance-custody.py");

const REAL_PNPM = execFileSync("/bin/sh", ["-c", "command -v pnpm"], { encoding: "utf8" }).trim();

const D = (n: string) => `example.invalid/lares-${n}@sha256:${"a".repeat(64)}`;

/** Every image a whole installation needs: the stack's four, the keeper's three, the roles' two. */
const IMAGES: Record<string, string> = {
  db: D("db"),
  console: D("console"),
  "lares-gateway": D("gateway"),
  caddy: D("caddy"),
  "lares-keeper": D("keeper"),
  "lares-egress-proxy": D("egress-proxy"),
  "lares-firewall-helper": D("firewall-helper"),
  "chief-of-staff": D("chief-of-staff"),
  creative: D("creative"),
};

const release = (images: Record<string, string> = IMAGES) =>
  JSON.stringify({
    release: "2026-10-01",
    images,
    migrations: { box: "001_baseline.sql" },
    breaking: [],
  });

/** Prepare disposable, test-owned custody before a fixture creates existing-install evidence. */
function prepareFreshCustody() {
  execFileSync("python3", [MAINTENANCE_CUSTODY, "prepare-fresh", prefix, "172.30.0.0/24", "--confirm-fresh"], {
    env: { ...process.env, LARES_MAINTENANCE_TESTING: "1", LARES_SUBNET: "172.30.0.0/24" },
  });
}

let dir: string, binDir: string, prefix: string, log: string, releaseFile: string;

function stub(name: string, body = "exit 0") {
  const p = join(binDir, name);
  // Real psql consumes piped SQL. Exiting early can SIGPIPE the producer under pipefail.
  // Query-mode calls use -tAc and must not consume the installer's prompt input.
  if (name === "docker") {
    body = `case "$*" in *" -tAc "*) ;; *" psql "*) cat >/dev/null ;; esac\n${body}`;
  }
  writeFileSync(p, `#!/usr/bin/env bash\nprintf '%s %s\\n' "${name}" "$*" >> "$STUB_LOG"\n${name === "docker" ? engineDockerPrelude() : ""}${body}\n`);
  chmodSync(p, 0o755);
}

const answers =
  ["lares.example.invalid", "owner@example.invalid", "A Name", "sk-ant-disposable-fixture-only"].join("\n") + "\n";

function run(args: string[] = ["--release", ""], input = answers, extraEnv: Record<string, string> = {}) {
  try {
    const stdout = execFileSync("/bin/bash", [SCRIPT, "--yes", ...args], {
      input,
      encoding: "utf8",
      env: {
        LARES_ENGINE_IMAGE: ENGINE_IMAGE, PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        STUB_LOG: log, LARES_PREFIX: prefix, HOME: process.env.HOME ?? dir,
        LARES_MAINTENANCE_TESTING: "1",
        ...extraEnv,
      },
    });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const install = () => run(["--release", releaseFile]);
const calls = () => readFileSync(log, "utf8");
function at(re: RegExp): number {
  const m = re.exec(calls());
  return m ? m.index : -1;
}

const keeperConfigPath = () => join(prefix, "etc", "lares", "keeper.json");
const keeperEnvPath = () => join(prefix, "etc", "lares", "keeper.env");
const readKeeperConfig = () => JSON.parse(readFileSync(keeperConfigPath(), "utf8"));

/** The compose env file, read the way `docker compose --env-file` reads it. */
function keeperEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(keeperEnvPath(), "utf8").split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lares-install-keeper-"));
  binDir = join(dir, "bin"); mkdirSync(binDir);
  prefix = join(dir, "root"); mkdirSync(prefix); prefix = realpathSync(prefix);
  log = join(dir, "stubs.log"); writeFileSync(log, "");
  releaseFile = join(dir, "release.json"); writeFileSync(releaseFile, release());
  for (const name of ["docker", "systemctl", "useradd", "groupadd", "chown", "chmod", "ufw", "curl", "openssl"]) stub(name);
  stub("stat", 'case "$*" in *%h*) /usr/bin/stat "$@" ;; *database-password*) echo 0:600 ;; *) echo 0:700 ;; esac');
  stub("lares-doctor");
  // Only the box's own renderers run for real; migrate and first-owner are logged and skipped.
  stub("pnpm", `case "$*" in *render-stack*|*render-keeper-config*) exec ${REAL_PNPM} "$@" ;; esac\nexit 0`);
  stub("id", "echo 0");
  stub("uname", "echo Linux");
  stub("free", 'echo "Mem: 8192 1024 7168"');
  stub("df", 'echo "/dev/x 100000000 1000000 99000000 1% /"');
  stub("ss", "exit 1");
  stub("lsb_release", "echo 24.04");
  stub("getent", 'if [ "$1" = "hosts" ]; then echo "203.0.113.10 $2"; fi');
  stub("hostname", 'if [ "$1" = "-I" ]; then echo "203.0.113.10"; fi');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the keeper the installer configures and starts", () => {
  it("does not say the keeper is up until its command socket answers, and stops with a clear message if it never does", () => {
    const r = run(["--release", releaseFile], answers, { LARES_KEEPER_WAIT_SECONDS: "2" });
    expect(r.code).toBe(75);
    expect(r.stdout).not.toContain("the keeper is up");
    expect(r.stderr).toContain("did not answer");
  });

  it("says the keeper is up once its command socket answers", async () => {
    const sockDir = join(prefix, "run", "lares-host");
    mkdirSync(sockDir, { recursive: true });
    const server = createServer(() => {}).listen(join(sockDir, "keeper.sock"));
    await new Promise((res) => server.once("listening", res));
    try {
      const r = await new Promise<{ code: number | null; stdout: string }>((res) => {
        execFile("/bin/bash", [SCRIPT, "--yes", "--release", releaseFile], {
          encoding: "utf8",
          env: { ...process.env, LARES_ENGINE_IMAGE: ENGINE_IMAGE, PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            STUB_LOG: log, LARES_PREFIX: prefix, HOME: process.env.HOME ?? dir, LARES_MAINTENANCE_TESTING: "1",
            LARES_KEEPER_WAIT_SECONDS: "5" },
        }, (e, stdout) => res({ code: e ? (e as any).code : 0, stdout }))
          .stdin?.end(answers);
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("the keeper is up");
    } finally {
      server.close();
    }
  });

  it("normalizes an empty or root host prefix without probing live host directories", () => {
    expect(execFileSync("python3", [KEEPER_VAULT_ROOTS, "path", "", "/srv/vault"], { encoding: "utf8" })).toBe("/srv/vault\n");
    expect(execFileSync("python3", [KEEPER_VAULT_ROOTS, "path", "/", "/var/lib/lares-vault-git"], { encoding: "utf8" })).toBe("/var/lib/lares-vault-git\n");
  });

  it("passes the canonical root prefix to the admission identity validator", () => {
    const shellValue = execFileSync("/bin/bash", ["-c", 'PREFIX=""; printf %s "${PREFIX:-/}"'], { encoding: "utf8" });
    expect(shellValue).toBe("/");
    expect(readFileSync(SCRIPT, "utf8")).toContain('"${PREFIX:-/}"; then');
  });

  it("writes role defaults that bind any first-agent name to the owner just created", () => {
    expect(install().code).toBe(0);
    const config = readKeeperConfig();
    // The owner id derive_owner_id produced from the answered address — the real one, not a
    // placeholder this step invented for itself.
    expect(config.lifecycle.bindings).toBeUndefined();
    expect(Object.keys(config.lifecycle.defaultBindings)).toEqual([
      "chief-of-staff",
      "creative",
    ]);
    for (const binding of Object.values(config.lifecycle.defaultBindings) as any[]) {
      expect(binding.ownerId).toBe("owner");
    }
    expect(config.lifecycle.defaultBindings["chief-of-staff"].secrets).toEqual({
      EVE_ROUTE_PASSWORD_FILE: join(prefix, "etc", "lares", "secrets", "eve-route-password"),
    });
    expect(config.lifecycle.defaultBindings.creative.secrets).toEqual({
      EVE_ROUTE_PASSWORD_FILE: join(prefix, "etc", "lares", "secrets", "eve-route-password"),
    });
    // Every image out of the release file this run was given.
    expect(config.lifecycle.imageByRole["chief-of-staff"]).toBe(D("chief-of-staff"));
    expect(config.lifecycle.squidImage).toBe(D("egress-proxy"));
    expect(config.lifecycle.firewallImage).toBe(D("firewall-helper"));
    // A release that names no sync-jobs image offers no Notion sync; nothing is invented.
    expect(config.lifecycle.services).toBeUndefined();
    // The same database, network and secrets this installation actually has.
    expect(config.db.database).toBe("lares_state");
    expect(config.lifecycle.network).toBe("lares-network");
    expect(config.lifecycle.reservedAddresses).toEqual(["172.30.0.254", "172.30.0.253"]);
    expect(readFileSync(join(prefix, "srv", "lares", "egress", "squid.conf"), "utf8"))
      .toBe("http_port 8888\nhttp_access deny all\n");
    expect(config.credentials).toEqual({ administrator: "owner@example.invalid", slot: "notion:shared", binding: "NOTION_TOKEN_FILE", prepared: true, inventoryComplete: true, retainedConsumers: [] });
    expect(config.secretsDir).toBe(join(prefix, "srv", "lares", "secrets"));
    expect(existsSync(join(config.secretsDir, "notion-token"))).toBe(false);
    expect(config.agentsDir).toBe(join(prefix, "srv", "lares", "agents"));
  });

  it("records next to keeper.json what the installer rendered, for lares doctor, and no leftover", () => {
    expect(install().code).toBe(0);
    const record = `${keeperConfigPath()}.rendered`;
    expect(existsSync(record)).toBe(true);
    expect(statSync(record).mode & 0o777).toBe(0o600);
    expect(existsSync(`${keeperConfigPath()}.partial.rendered`)).toBe(false);
    expect(parseProvenanceRecord(readFileSync(record, "utf8"))).not.toBeNull();
    expect(keeperConfigDifferences(readKeeperConfig(), parseProvenanceRecord(readFileSync(record, "utf8"))!)).toEqual([]);
  });

  it("leaves the keeper's configuration readable by root alone", () => {
    expect(install().code).toBe(0);
    const mode = statSync(keeperConfigPath()).mode & 0o777;
    expect(
      mode,
      `keeper.json is mode ${mode.toString(8)}. It names every path this installation keeps its ` +
        "secrets at, and the only process that reads it is the keeper container, which " +
        "compose.lares-keeper.yaml runs as `user: '0:0'` — so nothing but root needs it. " +
        "Fix: install.sh's run_keeper chmods it 0600, and bin/render-keeper-config.ts does too.",
    ).toBe(0o600);
  });

  it("creates the keeper-managed secret root as a root-only directory", () => {
    expect(install().code).toBe(0);
    const path = join(prefix, "srv", "lares", "secrets");
    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o700);
    expect(calls()).toContain(`chmod 0700 ${path}`);
    expect(calls()).toContain(`chown 0:0 ${path}`);
  }, 20_000);

  it("refuses a linked keeper-managed secret root", () => {
    prepareFreshCustody();
    const root = join(prefix, "srv", "lares");
    const outside = join(dir, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(root, "secrets"));
    const r = install();
    expect(r.code).toBe(78);
    expect(r.stderr).toMatch(/symbolic link/i);
    expect(existsSync(keeperConfigPath())).toBe(false);
  });

  // An update holds the maintenance run lock exclusively for its whole length while it stops the
  // keeper and the agents and upgrades their stores (maintenance-custody.py). The installer starts
  // and recreates the keeper, so it never runs then, and it holds the lock shared while it runs.
  it("refuses to run while an update runs, changing nothing, and runs once the update has finished", async () => {
    prepareFreshCustody();
    const lock = join(prefix, "var", "lib", "lares-maintenance", "custody", "operation.lock");
    const holder = spawn("python3", ["-c",
      "import fcntl, os, sys\n" +
      "fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)\n" +
      "fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n" +
      "print('held', flush=True)\n" +
      "sys.stdin.read()\n", lock], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      await once(holder.stdout!, "data");
      const r = install();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("an update is running on this server, so this did not start and nothing was changed");
      expect(r.stderr).toContain("Wait until the update has finished, then run this again");
      // Only the root check ran: no container, no setting, no secret.
      expect(calls()).not.toMatch(/^(docker|systemctl|pnpm|useradd|chown|chmod) /m);
      expect(existsSync(keeperConfigPath())).toBe(false);
      expect(existsSync(join(prefix, "etc", "lares", "installation.env"))).toBe(false);
    } finally {
      holder.stdin!.end();
      await once(holder, "exit");
    }
    const after = install();
    expect(after.code, after.stderr).toBe(0);
    expect(existsSync(keeperConfigPath())).toBe(true);
  });

  it("brings the keeper up only after the owner it binds the agent to exists", () => {
    expect(install().code).toBe(0);
    const owner = at(/first-owner\.ts --apply/);
    const up = at(/docker compose --env-file \S+ up -d/);
    expect(owner, "the owner was never created").toBeGreaterThan(-1);
    expect(
      owner,
      "the keeper was configured before the owner existed. Its first-agent role defaults carry " +
        "the owner's id, so starting it first binds the agent to nothing. Fix: in install.sh's " +
        "dispatch block, run_keeper goes after run_first_owner.",
    ).toBeLessThan(up);
  });

  it("gives the keeper's compose file every variable it refuses to start without", () => {
    expect(install().code).toBe(0);
    const env = keeperEnv();
    // Every `:?` variable compose.lares-keeper.yaml names. A missing one is not a default —
    // `docker compose` fails on it, loudly, with nothing brought up.
    const required = new Set(
      [...readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8").matchAll(/\$\{([A-Z_]+):\?/g)].map((m) => m[1]!),
    );
    for (const name of required) {
      expect(env[name], `${name} is named by compose.lares-keeper.yaml and set nowhere`).toBeTruthy();
    }
    // Exactly those, and nothing else — counted from both files rather than written down here,
    // so adding a mandatory variable to the compose file moves this test on its own, and a
    // variable the env file sets that nothing needs is caught too.
    const vaultRequired = new Set(
      [...readFileSync(COMMITTED_KEEPER_VAULT_COMPOSE, "utf8").matchAll(/\$\{([A-Z_]+):\?/g)].map((m) => m[1]!),
    );
    const optional = new Set(
      [...`${readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")}\n${readFileSync(COMMITTED_KEEPER_VAULT_COMPOSE, "utf8")}`.matchAll(/\$\{([A-Z_]+):-/g)].map((m) => m[1]!),
    );
    expect(Object.keys(env).sort()).toEqual([...new Set([...required, ...vaultRequired, ...optional, "COMPOSE_FILE"])].sort());
    expect(env.LARES_KEEPER_IMAGE).toBe(D("keeper"));
    expect(env.LARES_SQUID_IMAGE).toBe(D("egress-proxy"));
    expect(env.LARES_KEEPER_CONFIG).toBe(keeperConfigPath());
    expect(env.LARES_NETWORK).toBe("lares-network");
    expect(env.LARES_ROOT).toBe(join(prefix, "srv", "lares"));
    expect(env.LARES_VAULT_WORKING_ROOT).toBe(`"${join(prefix, "srv", "vault")}"`);
    expect(env.LARES_VAULT_BARE_ROOT).toBe(`"${join(prefix, "var", "lib", "lares-vault-git")}"`);
    expect(env.COMPOSE_FILE).toBe(`"${join(prefix, "opt", "lares", "compose.lares-keeper.yaml")}:${join(prefix, "opt", "lares", "compose.lares-keeper-vault.yaml")}"`);
  });

  it("renders the validated receipt identity into the exact read-only Keeper admission bind", () => {
    expect(install().code).toBe(0);
    const receipt = JSON.parse(readFileSync(join(prefix, "var/lib/lares-maintenance/custody/preparation.json"), "utf8"));
    const env = keeperEnv();
    const admission = join(prefix, "var/lib/lares-maintenance/admission");
    expect(env.LARES_MAINTENANCE_ADMISSION_DIR).toBe(admission);
    expect(env.LARES_MAINTENANCE_INSTALLATION_ID).toBe(receipt.installationId);
    expect(env.LARES_MAINTENANCE_EPOCH).toBe(String(receipt.epoch));
    const compose = parse(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")) as any;
    const keeper = compose.services["lares-keeper"];
    expect(keeper.entrypoint).toEqual([
      "/usr/local/lib/lares/maintenance-admission-v1", "/run/lares-maintenance/admission",
      "${LARES_MAINTENANCE_INSTALLATION_ID:?validated installation id required}",
      "${LARES_MAINTENANCE_EPOCH:?validated maintenance epoch required}", "--",
    ]);
    const mounts = keeper.volumes.filter((mount: any) => mount?.target === "/run/lares-maintenance/admission");
    expect(mounts).toEqual([{
      type: "bind", source: "${LARES_MAINTENANCE_ADMISSION_DIR:?validated admission directory required}",
      target: "/run/lares-maintenance/admission", read_only: true, bind: { create_host_path: false },
    }]);
  });

  it("starts egress through the fixed guard with only the receipt-bound admission child", () => {
    expect(install().code).toBe(0);
    const env = keeperEnv();
    const receipt = JSON.parse(readFileSync(join(prefix, "var/lib/lares-maintenance/custody/preparation.json"), "utf8"));
    const compose = parse(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")) as any;
    const proxy = compose.services["lares-egress-proxy"];
    expect(proxy.container_name).toBe("lares-egress-proxy");
    expect(proxy.entrypoint).toEqual([
      "/usr/bin/python3", "-I", "/usr/local/lib/lares/maintenance-admission.py",
    ]);
    expect(proxy.command).toEqual(["squid", "-N", "-f", "/config/squid.conf"]);
    expect(proxy.environment).toEqual({
      LARES_MAINTENANCE_INSTALLATION_ID: "${LARES_MAINTENANCE_INSTALLATION_ID:?validated installation id required}",
      LARES_MAINTENANCE_EPOCH: "${LARES_MAINTENANCE_EPOCH:?validated maintenance epoch required}",
    });
    expect(env.LARES_MAINTENANCE_INSTALLATION_ID).toBe(receipt.installationId);
    expect(env.LARES_MAINTENANCE_EPOCH).toBe(String(receipt.epoch));
    expect(proxy.init).toBe(true);
    expect(proxy.restart).toBe("unless-stopped");
    expect(proxy.tmpfs).toEqual(["/run:rw,nosuid,nodev,noexec,size=1m,mode=0755"]);
    expect(proxy.networks).toEqual({
      "lares-network": { ipv4_address: "${LARES_PROXY_ADDRESS:?reserved proxy address}" },
    });
    expect(proxy.volumes).toEqual([
      "${LARES_EGRESS_DIR:?absolute egress directory}:/config:ro",
      {
        type: "bind",
        source: "${LARES_MAINTENANCE_ADMISSION_DIR:?validated admission directory required}",
        target: "/run/lares-maintenance/admission",
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);
    expect(JSON.stringify(proxy.volumes)).not.toMatch(/custody|preparation\.json|lares-maintenance:\/run/);
  });

  // THE DEFECT THIS CATCHES, AND WHY NO OTHER TEST HERE COULD. `bin/keeper.ts` does
  // `loadKeeperConfig()` and then `keeperPool(config.db)` as its first two statements, and
  // `keeperPool` reads `db.passwordFile` EAGERLY — `readFileSync` inside the Pool constructor,
  // not on first query. If that path is not inside something compose mounts into the container,
  // the keeper throws "keeper: database credentials unavailable" and exits, `restart:
  // unless-stopped` restarts it for ever, and `docker compose up -d` still exits 0 — so
  // run_keeper says "the keeper is up" about a container that cannot start. `adminDb` is the
  // same file one line later.
  //
  // BOTH SIDES ARE DERIVED, never restated: the paths come out of the keeper.json this run
  // actually wrote, and the mounts out of compose.lares-keeper.yaml's own volumes, with its
  // `${…:?}` variables resolved from the env file this run actually rendered. A path added to
  // keeper.json later is checked by this test without anybody remembering to add it here.
  it("keeps every path it tells the keeper to read inside something the container mounts", () => {
    expect(install().code).toBe(0);
    const env = keeperEnv();
    const doc = parse(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")) as any;

    /** `${NAME:?why}` → the value the rendered env file gives NAME. */
    const expand = (s: string) => s.replace(/\$\{([A-Z_]+)(?::([?-][^}]*))?\}/g, (_, name, fallback) => {
      const value = env[name];
      if (value) return value;
      if (typeof fallback === "string" && fallback.startsWith("-")) return fallback.slice(1);
      expect(value, `${name} is used by compose.lares-keeper.yaml and set nowhere`).toBeTruthy();
      return value!;
    });

    // What the keeper container can see: the TARGET side of each of its own volumes. Checking
    // targets rather than sources also keeps this file's "mount keeper-owned roots at the SAME
    // absolute path" rule honest — a mount that renamed a directory on the way in would move
    // the path out from under the keeper and this would say so.
    const mounted = (doc.services["lares-keeper"].volumes as Array<string | { target: string }>)
      .map((v) => typeof v === "string" ? expand(v).split(":")[1]! : expand(v.target));

    /** Every absolute path the rendered configuration names, wherever it sits in the tree. */
    const paths: string[] = [];
    const walk = (value: unknown) => {
      if (typeof value === "string") { if (value.startsWith("/")) paths.push(value); }
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    const config = readKeeperConfig();
    walk(config);
    expect(paths.length).toBeGreaterThan(5);

    // The in-container side of a runtime binding is a path inside the AGENT's container, not the
    // keeper's. This set also records configuration paths passed to Docker as host-side bind
    // sources, which the keeper itself does not open.
    const chief = readKeeperConfig().lifecycle.defaultBindings["chief-of-staff"];
    const keeperHostMountSources = new Set<string>();
    const admissionHostDirectory = config.lifecycle.maintenanceAdmission.hostDirectory;
    const admissionMounts = doc.services["lares-keeper"].volumes.filter((mount: any) =>
      mount && typeof mount === "object" && mount.target === "/run/lares-maintenance/admission",
    );
    expect(admissionMounts).toEqual([{
      type: "bind",
      source: "${LARES_MAINTENANCE_ADMISSION_DIR:?validated admission directory required}",
      target: "/run/lares-maintenance/admission",
      read_only: true,
      bind: { create_host_path: false },
    }]);
    expect(expand(admissionMounts[0].source)).toBe(admissionHostDirectory);
    keeperHostMountSources.add(admissionHostDirectory);
    if (config.modelPurposeRuntimeDir) {
      // This is a host path passed to Docker when Keeper renders the chief's Compose file. It
      // need not exist inside Keeper at the same absolute path; the keeper compose mounts the
      // host socket root at /run/lares, while the role compose uses this exact host source.
      expect(config.modelPurposeRuntimeDir).toBe(join(env.LARES_SOCKET_DIR!, "model-purpose"));
      expect(mounted).toContain("/run/lares");
      const keeperModelPurposeDir = join("/run/lares", "model-purpose");
      expect(config.modelPurposeRuntimeDir).not.toBe(keeperModelPurposeDir);
      expect(join(config.modelPurposeRuntimeDir, "gateway.sock")).not.toBe(join(keeperModelPurposeDir, "gateway.sock"));
      keeperHostMountSources.add(config.modelPurposeRuntimeDir);
    }
    const agentSide = new Set<string>([
      ...chief.mounts.map((m: { target: string }) => m.target),
      ...(chief.environment.DEADLINE_CALENDAR_FILE ? [chief.environment.DEADLINE_CALENDAR_FILE] : []),
    ]);

    for (const path of paths) {
      if (agentSide.has(path) || keeperHostMountSources.has(path)) continue;
      // `/app/...` is the keeper's OWN image (rolesDir, templatesDir) — inside the container by
      // construction, never a host path, so no mount can or should cover it.
      if (path.startsWith("/app/")) continue;
      expect(
        mounted.some((m) => path === m || path.startsWith(`${m}/`)),
        `keeper.json names ${path}, and compose.lares-keeper.yaml mounts none of ` +
          `${JSON.stringify(mounted)} that contains it. The keeper reads its own configuration ` +
          "from inside the container, so a path no mount covers is a file it cannot open — and " +
          "db.passwordFile is read eagerly at startup, so the keeper crash-loops while " +
          "`docker compose up -d` still exits 0. Fix: mount that directory into the " +
          "lares-keeper service at the same absolute path, and give run_keeper the variable.",
      ).toBe(true);
    }
  });

  it("mounts staged gateway-budget sources as exact read-only Keeper files only", () => {
    const keeper = parse(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")) as any;
    const volumes = keeper.services["lares-keeper"].volumes as Array<string | Record<string, unknown>>;
    const key = volumes.find(value => typeof value !== "string" && String(value.source).includes("GATEWAY_BUDGET_SERVICE_KEY_FILE")) as Record<string, any>;
    const policy = volumes.find(value => typeof value !== "string" && String(value.source).includes("NATIVE_POLICY_FILE")) as Record<string, any>;
    expect(key).toMatchObject({
      type: "bind",
      source: "${LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE:-/dev/null}",
      target: "${LARES_GATEWAY_BUDGET_SERVICE_KEY_TARGET:-/run/secrets/gateway-budget-unused-key}",
      read_only: true,
      bind: { create_host_path: false },
    });
    expect(policy).toMatchObject({
      type: "bind",
      source: "${LARES_NATIVE_POLICY_FILE:-/dev/null}",
      target: "${LARES_NATIVE_POLICY_TARGET:-/etc/lares/native-policy-unused.json}",
      read_only: true,
      bind: { create_host_path: false },
    });
    expect(Object.keys(keeper.services)).toEqual(["lares-keeper", "lares-egress-proxy"]);
  });

  it("mounts the outside-custody database password as an exact read-only bind without creating a host file",()=>{
    const keeper=parse(readFileSync(COMMITTED_KEEPER_COMPOSE,"utf8")) as any;
    const volume=keeper.services["lares-keeper"].volumes.find((value:any)=>typeof value!=="string"&&String(value.source).includes("LARES_OUTSIDE_CUSTODY_PASSWORD_FILE"));
    expect(volume).toMatchObject({type:"bind",source:"${LARES_OUTSIDE_CUSTODY_PASSWORD_FILE:?outside custody database password file required}",
      target:"${LARES_OUTSIDE_CUSTODY_PASSWORD_FILE:?outside custody database password file required}",read_only:true,bind:{create_host_path:false}});
  });

  it("installs the keeper's own compose file at the path it brings up, unchanged", () => {
    expect(install().code).toBe(0);
    const installed = join(prefix, "opt", "lares", "compose.lares-keeper.yaml");
    expect(existsSync(installed)).toBe(true);
    expect(readFileSync(installed, "utf8")).toBe(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8"));
    expect(keeperEnv().COMPOSE_FILE).toBe(`"${installed}:${join(prefix, "opt", "lares", "compose.lares-keeper-vault.yaml")}"`);
    expect(calls()).toMatch(/docker compose --env-file \S+ up -d/);
  });

  it("clears an inherited COMPOSE_FILE before applying the saved Keeper selection", () => {
    stub("docker", 'case "$*" in *"compose --env-file"*) if [ -n "${COMPOSE_FILE:-}" ]; then echo "inherited COMPOSE_FILE reached Compose" >&2; exit 19; fi ;; esac\nexit 0');
    const r = run(["--release", releaseFile], answers, { COMPOSE_FILE: "/untrusted/override.yaml" });
    expect(r.code, r.stderr).toBe(0);
    expect(keeperEnv().COMPOSE_FILE).toBe(`"${join(prefix, "opt", "lares", "compose.lares-keeper.yaml")}:${join(prefix, "opt", "lares", "compose.lares-keeper-vault.yaml")}"`);
    expect(r.stderr).not.toContain("inherited COMPOSE_FILE reached Compose");
  });

  it("activates exact Vault mounts only from a validated published inventory", () => {
    expect(install().code).toBe(0);
    const inventory = join(prefix, "srv", "lares", "installation", "vault-storage.json");
    const workingRoot = join(prefix, "srv", "vault"), bareRoot = join(prefix, "var", "lib", "lares-vault-git");
    const installed = join(prefix, "opt", "lares", "compose.lares-keeper-vault.yaml");
    expect(existsSync(inventory)).toBe(true);
    expect(existsSync(workingRoot)).toBe(true);
    expect(existsSync(bareRoot)).toBe(true);
    expect(readFileSync(installed, "utf8")).toBe(readFileSync(COMMITTED_KEEPER_VAULT_COMPOSE, "utf8"));
    expect(keeperEnv().LARES_VAULT_WORKING_ROOT).toBe(`"${workingRoot}"`);
    expect(keeperEnv().LARES_VAULT_BARE_ROOT).toBe(`"${bareRoot}"`);
    expect(at(/vault-storage\.ts verify-plan/)).toBeLessThan(at(/docker compose --env-file \S+ up -d/));

    const optional = parse(readFileSync(COMMITTED_KEEPER_VAULT_COMPOSE, "utf8")) as any;
    const volumes = optional.services["lares-keeper"].volumes;
    expect(volumes).toEqual([
      { type: "bind", source: "${LARES_VAULT_WORKING_ROOT:?prepared Vault working root required}", target: "/srv/vault", bind: { create_host_path: false } },
      { type: "bind", source: "${LARES_VAULT_BARE_ROOT:?prepared Vault bare root required}", target: "/var/lib/lares-vault-git", bind: { create_host_path: false } },
    ]);
    const base = parse(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")) as any;
    expect(base.services["lares-keeper"].volumes.join("\n")).not.toMatch(/\/srv\/vault|lares-vault-git/);
  });

  it("refuses by name when the release names no image the keeper needs, and starts nothing", () => {
    const { "lares-firewall-helper": _drop, ...images } = IMAGES;
    writeFileSync(releaseFile, release(images));
    const r = install();
    expect(r.code).toBe(78);
    // The engine's own sentence (release-manifest.ts's imageFor), not a restatement in shell.
    expect(r.stderr).toMatch(/no image for "lares-firewall-helper"/);
    expect(existsSync(keeperConfigPath())).toBe(false);
    // The outside custody key this failed run made is taken back, so the re-run is not a half-finished setup.
    expect(existsSync(join(prefix, "var", "lib", "lares", "outside-custody"))).toBe(false);
    expect(at(/docker compose \S*.*compose\.lares-keeper\.yaml up -d/)).toBe(-1);
    // Everything earlier survives, so a re-run with a complete release resumes.
    expect(existsSync(join(prefix, "opt", "lares", "compose.yaml"))).toBe(true);
    expect(existsSync(join(prefix, "etc", "lares", "secrets", "token-enc-key"))).toBe(true);
  });

  it("says what is left untouched when the keeper does not come up", () => {
    stub("docker", 'printf "%s %s\\n" "docker" "$*" >> "$STUB_LOG"\ncase "$*" in *"--env-file"*" up -d"*) echo "docker: no such image" >&2; exit 1 ;; esac\nexit 0');
    const r = install();
    expect(r.code).toBe(78);
    expect(r.stderr).toMatch(/left exactly as it is/);
    // The configuration it already wrote is one of the things left alone.
    expect(existsSync(keeperConfigPath())).toBe(true);
  });

  describe("a new server holding only the settings copied from a backup", () => {
    // docs/install.md, "Restoring onto a new server", steps 4 and 5: exactly these, then the installer.
    const BUNDLE = ["etc/lares/installation.env", "etc/lares/console-oauth.env", "etc/lares/backup.env",
      "etc/lares/restic-password", "etc/lares/secrets", "srv/lares/secrets"];
    // What a dry run says, what a real run says, and the opening of the first screen a real run shows.
    const RESTORED_LINE = "found settings copied from a backup on an otherwise empty machine — this would install fresh, using them.";
    const RESTORED_REAL_LINE = "found settings copied from a backup on an otherwise empty machine — installing fresh, using them.";
    const RESTORED_SCREEN = "this box holds only settings copied from a backup.";
    const HINT = "If you copied a backup's settings onto this machine to restore it, they are not exactly what docs/install.md (\"Restoring onto a new server\") has you copy, so they were not used: ";
    const receipt = () => join(prefix, "var/lib/lares-maintenance/custody/preparation.json");
    /** An installed server's bundle, put onto this machine after everything else on it was removed. */
    const newServerWithBundle = () => {
      expect(install().code).toBe(0);
      const etc = join(prefix, "etc", "lares");
      if (!existsSync(join(etc, "console-oauth.env"))) {
        writeFileSync(join(etc, "console-oauth.env"), "GOOGLE_CLIENT_ID_CONSOLE=100000000000-fixture.apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET_CONSOLE=fixture\n");
      }
      writeFileSync(join(etc, "backup.env"), "RESTIC_REPOSITORY='/srv/elsewhere'\nRESTIC_PASSWORD_FILE='/etc/lares/restic-password'\n");
      writeFileSync(join(etc, "restic-password"), "fixture-repository-password\n");
      mkdirSync(join(prefix, "srv", "lares", "secrets"), { recursive: true });
      writeFileSync(join(prefix, "srv", "lares", "secrets", "agent-gateway-key"), "fixture\n");
      const saved = join(dir, "bundle");
      for (const path of BUNDLE) cpSync(join(prefix, path), join(saved, path), { recursive: true });
      rmSync(prefix, { recursive: true, force: true });
      mkdirSync(prefix);
      for (const path of BUNDLE) cpSync(join(saved, path), join(prefix, path), { recursive: true });
      writeFileSync(log, "");
      return saved;
    };
    const refusedAsToday = (r: { code: number; stdout: string; stderr: string }) => {
      expect(r.code, r.stdout + r.stderr).toBe(78);
      for (const line of [RESTORED_LINE, RESTORED_REAL_LINE, RESTORED_SCREEN]) expect(r.stdout + r.stderr).not.toContain(line);
    };
    /** Every path under the prefix with its kind, mode and contents: what "changes nothing" compares. */
    const tree = (): string[] => {
      const out: string[] = [];
      const walk = (rel: string) => {
        for (const name of readdirSync(join(prefix, rel)).sort()) {
          const path = rel ? `${rel}/${name}` : name;
          const info = lstatSync(join(prefix, path));
          if (info.isDirectory()) { out.push(`${path}/ ${(info.mode & 0o7777).toString(8)}`); walk(path); }
          else out.push(`${path} ${(info.mode & 0o7777).toString(8)} ${info.isFile() ? readFileSync(join(prefix, path), "utf8") : "link"}`);
        }
      };
      walk("");
      return out;
    };

    it("installs fresh with them, preparing custody exactly as a first install does and keeping every copied file", () => {
      const saved = newServerWithBundle();
      const r = install();
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout + r.stderr).toContain(`install: ${RESTORED_SCREEN}`);
      expect(r.stdout + r.stderr).toContain(`install: ${RESTORED_REAL_LINE}`);
      expect(r.stdout + r.stderr).not.toContain(RESTORED_LINE);
      expect(r.stdout + r.stderr).not.toContain("this box has nothing here yet");
      expect(r.stdout + r.stderr).not.toContain("found an existing or unfinished installation");
      expect(JSON.parse(readFileSync(receipt(), "utf8"))).toMatchObject({ version: 1, epoch: 1, complete: true });
      for (const name of readdirSync(join(saved, "etc/lares/secrets"))) {
        expect(readFileSync(join(prefix, "etc/lares/secrets", name), "utf8"), name).toBe(readFileSync(join(saved, "etc/lares/secrets", name), "utf8"));
      }
      expect(readFileSync(join(prefix, "srv/lares/secrets/agent-gateway-key"), "utf8")).toBe("fixture\n");
      expect(existsSync(keeperConfigPath())).toBe(true);
    }, 60_000);

    it.each([
      // The refusal names what differs only while there is no custody (custody means an installation).
      ["a custody folder, even an empty one", () => mkdirSync(join(prefix, "var/lib/lares-maintenance"), { recursive: true }), null],
      ["database data", () => mkdirSync(join(prefix, "var/lib/lares/postgres"), { recursive: true }),
        "var/lib/lares/postgres is here, and a backup's settings do not include it"],
      ["a stack file", () => { mkdirSync(join(prefix, "opt/lares"), { recursive: true }); writeFileSync(join(prefix, "opt/lares/compose.yaml"), "services: {}\n"); },
        "opt/lares/compose.yaml is here, and a backup's settings do not include it"],
      ["an unknown file beside the copied settings", () => writeFileSync(join(prefix, "etc/lares/keeper.json"), "{}\n"),
        "etc/lares/keeper.json is here, and a backup's settings do not include it"],
      ["an unknown folder in the install folder", () => mkdirSync(join(prefix, "srv/lares/agents")),
        "srv/lares/agents is here, and a backup's settings do not include it"],
      ["one of the copied files missing", () => rmSync(join(prefix, "etc/lares/backup.env")), "etc/lares/backup.env is missing"],
      ["the token folder missing from an otherwise complete copy", () => rmSync(join(prefix, "srv/lares/secrets"), { recursive: true }),
        "srv/lares/secrets is missing"],
      ["the copy of an older snapshot, which has no token folder at all", () => rmSync(join(prefix, "srv/lares"), { recursive: true }),
        "srv/lares is missing"],
      ["a copied file that is a link", () => { rmSync(join(prefix, "etc/lares/restic-password")); symlinkSync(join(dir, "elsewhere"), join(prefix, "etc/lares/restic-password")); },
        "etc/lares/restic-password is not a plain file (a link is neither)"],
      ["the settings folder writable by its group", () => chmodSync(join(prefix, "etc/lares"), 0o775),
        "etc/lares can be changed by others than its owner"],
      ["the install folder writable by anyone", () => chmodSync(join(prefix, "srv/lares"), 0o777),
        "srv/lares can be changed by others than its owner"],
      ["a container of an installation", () => stub("docker", 'case "$*" in *"ps --all --quiet --filter label=com.docker.compose.project=lares"*) echo abc123 ;; esac\nexit 0'),
        "containers of an installation are on this machine"],
      ["Docker not answering when the installer asks for containers", () => stub("docker", 'case "$*" in *"ps --all --quiet --filter label=com.docker.compose.project=lares"*) echo "Cannot connect to the Docker daemon" >&2; exit 1 ;; esac\nexit 0'),
        "Docker could not be asked whether containers of an installation are on this machine"],
    ] as [string, () => void, string | null][])("with %s, refuses as it does today, prepares nothing and adopts nothing", (_label, extra, why) => {
      newServerWithBundle();
      extra();
      const custodyBefore = existsSync(join(prefix, "var/lib/lares-maintenance")) ? readdirSync(join(prefix, "var/lib/lares-maintenance")) : null;
      const r = install();
      refusedAsToday(r);
      if (why === null) expect(r.stdout + r.stderr).not.toContain(HINT);
      else expect(r.stderr).toContain(`${HINT}${why}`);
      expect(existsSync(receipt())).toBe(false);
      expect(existsSync(join(prefix, "var/lib/lares-maintenance")) ? readdirSync(join(prefix, "var/lib/lares-maintenance")) : null).toEqual(custodyBefore);
    }, 60_000);

    it("a dry run with them says it would install fresh with them, and changes nothing", () => {
      newServerWithBundle();
      const before = tree();
      const r = run(["--dry-run", "--release", releaseFile]);
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`install: ${RESTORED_LINE}`);
      expect(r.stdout).toContain("install: this was a dry run. Nothing has been changed.");
      expect(r.stdout).not.toContain(RESTORED_REAL_LINE);
      expect(r.stdout).not.toContain("found an existing or unfinished installation");
      expect(tree()).toEqual(before);
    }, 60_000);

    it("custody refuses the copied settings unless the installer asks for them, and refuses anything more even then", () => {
      newServerWithBundle();
      let said = "";
      const custody = (...args: string[]) => {
        said = "";
        try {
          said = execFileSync("python3", [MAINTENANCE_CUSTODY, ...args], { env: { ...process.env, LARES_MAINTENANCE_TESTING: "1" }, stdio: "pipe", encoding: "utf8" });
          return 0;
        } catch (error) { said = String((error as { stdout?: string }).stdout ?? ""); return (error as { status: number }).status; }
      };
      expect(custody("holds-only-restored-settings", prefix)).toBe(0);
      expect(said).toBe("");
      expect(custody("prepare-fresh", prefix, "172.30.0.0/24", "--confirm-fresh")).not.toBe(0);
      expect(existsSync(join(prefix, "var/lib/lares-maintenance"))).toBe(false);
      mkdirSync(join(prefix, "srv/taste"));
      writeFileSync(join(prefix, "etc/lares/keeper.env"), "NOT_SHOWN=fixture-value-that-must-not-be-printed\n");
      rmSync(join(prefix, "etc/lares/console-oauth.env"));
      expect(custody("holds-only-restored-settings", prefix)).toBe(1);
      // Names only, all of them, and never what a file holds.
      expect(said).toBe("srv/taste is here, and a backup's settings do not include it; etc/lares/console-oauth.env is missing; "
        + "etc/lares/keeper.env is here, and a backup's settings do not include it\n");
      expect(said).not.toContain("fixture-value");
      rmSync(join(prefix, "etc/lares/keeper.env"));
      writeFileSync(join(prefix, "etc/lares/console-oauth.env"), "GOOGLE_CLIENT_ID_CONSOLE=100000000000-fixture.apps.googleusercontent.com\n");
      expect(custody("prepare-fresh", prefix, "172.30.0.0/24", "--confirm-fresh", "--restored-settings")).not.toBe(0);
      expect(existsSync(join(prefix, "var/lib/lares-maintenance"))).toBe(false);
      rmSync(join(prefix, "srv/taste"), { recursive: true });
      expect(custody("prepare-fresh", prefix, "172.30.0.0/24", "--confirm-fresh", "--restored-settings")).toBe(0);
      expect(existsSync(receipt())).toBe(true);
      // Once custody exists, the copied settings are an installation like any other.
      expect(custody("holds-only-restored-settings", prefix)).toBe(1);
      expect(custody("prepare-fresh", prefix, "172.30.0.0/24", "--confirm-fresh", "--restored-settings")).not.toBe(0);
    }, 60_000);

    it("a first install on an empty machine and a re-run on an installed one say what they always said", () => {
      const first = install();
      expect(first.code).toBe(0);
      expect(first.stdout + first.stderr).toContain("found no existing installation under");
      expect(first.stdout + first.stderr).not.toContain(RESTORED_LINE);
      const again = install();
      expect(again.code).toBe(0);
      expect(again.stdout + again.stderr).toContain("found an existing or unfinished installation");
      expect(again.stdout + again.stderr).not.toContain(RESTORED_LINE);
    }, 60_000);
  });

  // These run the installer two or three times each; a slow runner takes longer than the file's 20 s.
  describe("outside custody", { timeout: 60_000 }, () => {
    const keyFile = () => join(prefix, "var", "lib", "lares", "outside-custody", "key");

    it("a fresh install switches outside custody on: a key, a custody block bound to it, a route of its own with no hosts, and a pinned keeper", () => {
      expect(install().code).toBe(0);
      const config = readKeeperConfig();
      const key = readFileSync(keyFile());
      expect(key.length).toBe(32);
      expect(statSync(keyFile()).mode & 0o777).toBe(0o400);
      expect(config.outsideCustody.keyFingerprint).toBe(createHash("sha256").update(key).digest("hex"));
      expect(config.outsideCustody.routeConsumerName).toBe("outside-route");
      expect(config.lifecycle.egress.legacyConsumers).toEqual([{ name: "outside-route", address: "172.30.0.253", hosts: [] }]);
      expect(keeperEnv().LARES_KEEPER_ADDRESS).toBe("172.30.0.253");
      expect(keeperEnv().LARES_OUTSIDE_CUSTODY_KEY_FILE).toBe(keyFile());
    });

    it("an update of an install that has none of it switches it on once, and a second run changes nothing", () => {
      expect(install().code).toBe(0);
      // Make this look like an install from before: no block, no route, no key.
      const config = readKeeperConfig();
      delete config.outsideCustody;
      config.lifecycle.egress.legacyConsumers = [];
      writeFileSync(keeperConfigPath(), JSON.stringify(config, null, 2) + "\n");
      rmSync(join(prefix, "var", "lib", "lares", "outside-custody"), { recursive: true, force: true });
      expect(install().code).toBe(0);
      const first = readKeeperConfig(), keyBefore = readFileSync(keyFile());
      expect(first.outsideCustody.routeConsumerName).toBe("outside-route");
      expect(install().code).toBe(0);
      expect(readKeeperConfig().outsideCustody).toEqual(first.outsideCustody);
      expect(readKeeperConfig().lifecycle.egress.legacyConsumers).toEqual(first.lifecycle.egress.legacyConsumers);
      expect(readFileSync(keyFile()).equals(keyBefore)).toBe(true);
    });

    it("a hand-set host on the route survives an update", () => {
      expect(install().code).toBe(0);
      const config = readKeeperConfig();
      config.lifecycle.egress.legacyConsumers[0].hosts = ["static.example.invalid"];
      writeFileSync(keeperConfigPath(), JSON.stringify(config, null, 2) + "\n");
      expect(install().code).toBe(0);
      expect(readKeeperConfig().lifecycle.egress.legacyConsumers[0].hosts).toEqual(["static.example.invalid"]);
    });

    it("refuses, changing nothing, when a key exists without a custody block (half-finished setup)", () => {
      expect(install().code).toBe(0);
      const config = readKeeperConfig();
      delete config.outsideCustody;
      config.lifecycle.egress.legacyConsumers = [];
      writeFileSync(keeperConfigPath(), JSON.stringify(config, null, 2) + "\n");
      const before = readFileSync(keyFile());
      const result = install();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/operator recovery/);
      expect(readKeeperConfig().outsideCustody).toBeUndefined();
      expect(readFileSync(keyFile()).equals(before)).toBe(true);
    });
  });

  describe("re-running the installer", () => {
    const calendar = () => join(prefix, "srv", "lares", "installation", "deadline-calendar.json");
    const IN_CONTAINER = "/srv/lares/installation/deadline-calendar.json";
    const secretsDir = () => join(prefix, "etc", "lares", "secrets");
    const personalCompose = () => join(prefix, "opt", "lares", "compose.lares-keeper-personal.yaml");
    /** The block configure-google-keeper.py writes, with its files really there (root-owned in life). */
    const google = () => {
      const files = ["token-enc-key", "google-client-id-work", "google-client-secret-work"].map((n) => join(secretsDir(), n));
      mkdirSync(secretsDir(), { recursive: true });
      for (const f of files) writeFileSync(f, "fixture\n");
      return {
        principal: "owner",
        tokenKeyFile: files[0]!,
        clients: { work: { clientIdFile: files[1]!, clientSecretFile: files[2]! } },
      };
    };
    const setRuntime = (key: "google" | "microsoft", value: unknown) => {
      const config = readKeeperConfig();
      if (value === undefined) delete config.lifecycle.runtime[key]; else config.lifecycle.runtime[key] = value;
      writeFileSync(keeperConfigPath(), JSON.stringify(config, null, 2) + "\n");
    };
    const overrideMounts = () =>
      (parse(readFileSync(personalCompose(), "utf8")) as any).services["lares-keeper"].volumes as Array<Record<string, any>>;
    /** docker reports a running keeper only when asked which containers the keeper's compose has. */
    const keeperIsRunning = () =>
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; esac\nexit 0');
    const recreates = () => (calls().match(/up -d --force-recreate lares-keeper/g) ?? []).length;
    const putCalendar = () => {
      mkdirSync(dirname(calendar()), { recursive: true });
      writeFileSync(calendar(), "[]");
    };

    it("binds the calendar for the chief of staff only when the file is there", () => {
      prepareFreshCustody();
      putCalendar();
      expect(install().code).toBe(0);
      const { defaultBindings } = readKeeperConfig().lifecycle;
      expect(defaultBindings["chief-of-staff"].mounts).toEqual([
        { source: calendar(), target: IN_CONTAINER, readOnly: true },
      ]);
      // OWNER_HOME_TZ is whatever zone the test host reports (none on some hosts);
      // keeper-config.test.ts pins how it is passed on.
      const { OWNER_HOME_TZ: _chiefTz, ...chiefEnv } = defaultBindings["chief-of-staff"].environment;
      const { OWNER_HOME_TZ: _creativeTz, ...creativeEnv } = defaultBindings.creative.environment;
      expect(chiefEnv).toEqual({ DEADLINE_CALENDAR_FILE: IN_CONTAINER });
      expect(defaultBindings.creative.mounts).toEqual([]);
      expect(creativeEnv).toEqual({});
    });

    it("warns and binds nothing when the calendar is a link", () => {
      prepareFreshCustody();
      mkdirSync(dirname(calendar()), { recursive: true });
      writeFileSync(join(dir, "elsewhere.json"), "[]");
      symlinkSync(join(dir, "elsewhere.json"), calendar());
      const r = install();
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout + r.stderr).toMatch(/not a plain file/);
      expect(readKeeperConfig().lifecycle.defaultBindings["chief-of-staff"].mounts).toEqual([]);
    });

    it("keeps the Google settings and does not restart an unchanged keeper", () => {
      expect(install().code).toBe(0);
      const block = google();
      setRuntime("google", block);
      keeperIsRunning();
      // Giving the keeper its new mounts is the one reason to recreate it here: keeper.json itself is carried over unchanged.
      expect(install().code).toBe(0);
      expect(readKeeperConfig().lifecycle.runtime.google).toEqual(block);
      expect(recreates()).toBe(1);
      // The container's log is saved before the recreate discards it.
      const logAt = calls().search(/docker compose --env-file \S+ logs --no-color lares-keeper/);
      expect(logAt).toBeGreaterThan(-1);
      expect(logAt).toBeLessThan(calls().search(/--force-recreate lares-keeper/));
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
      // Three whole installer runs. Measured on one re-run (2.2 s on a laptop): the stack and
      // keeper-config renderers, real TypeScript started through tsx, take 1.3 s of it, the python
      // helpers most of the rest; the update-lock wrapper adds about 20 ms. A CI runner is about
      // three times slower, so three runs land near 19 s: slow by nature, not a wait.
    }, 60_000);

    it("leaves keeper.json on the same file when a run renders it byte-identical", () => {
      expect(install().code).toBe(0);
      const before = statSync(keeperConfigPath()).ino;
      const text = readFileSync(keeperConfigPath(), "utf8");
      keeperIsRunning();
      expect(install().code).toBe(0);
      expect(readFileSync(keeperConfigPath(), "utf8")).toBe(text);
      // Same inode: the running keeper's bind mount still points at the current file.
      expect(statSync(keeperConfigPath()).ino).toBe(before);
      expect(recreates()).toBe(0);
    }, 60_000);

    it("sets keeper.json back to 0600 in place when a run renders it byte-identical", () => {
      expect(install().code).toBe(0);
      const before = statSync(keeperConfigPath()).ino;
      expect(install().code).toBe(0);
      expect(statSync(keeperConfigPath()).ino).toBe(before);
      // chmod is stubbed here, so the recorded call is the proof: it names the existing file.
      expect(calls()).toContain(`chmod 0600 ${keeperConfigPath()}`);
      expect(calls()).toContain(`chown 0:0 ${keeperConfigPath()}`);
    }, 60_000);

    it("replaces a symlinked keeper.json with a real file even when the bytes match", () => {
      expect(install().code).toBe(0);
      const target = `${keeperConfigPath()}.target`;
      renameSync(keeperConfigPath(), target);
      symlinkSync(target, keeperConfigPath());
      keeperIsRunning();
      expect(install().code).toBe(0);
      expect(lstatSync(keeperConfigPath()).isSymbolicLink()).toBe(false);
      // The running keeper is bound to the old link target, so it is recreated.
      expect(recreates()).toBe(1);
    }, 60_000);

    it("replaces a hard-linked keeper.json with its own file even when the bytes match", () => {
      expect(install().code).toBe(0);
      const old = statSync(keeperConfigPath()).ino;
      linkSync(keeperConfigPath(), `${keeperConfigPath()}.other`);
      keeperIsRunning();
      expect(install().code).toBe(0);
      expect(statSync(keeperConfigPath()).nlink).toBe(1);
      expect(statSync(keeperConfigPath()).ino).not.toBe(old);
      expect(recreates()).toBe(1);
    }, 60_000);

    const keeperLogDir = () => join(prefix, "var", "log", "lares");
    const recreatePending = () => join(prefix, "etc", "lares", "keeper.recreate-pending");

    it("stops without recreating the keeper when docker cannot read its log, and recreates it on the next run", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      // The keeper is running, but asking docker for its log fails.
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; *" logs --no-color lares-keeper"*) echo "log read failed" >&2; exit 1 ;; esac\nexit 0');
      const r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toMatch(/the keeper's log could not be saved to \S+keeper-before-recreate-\S+\.log/);
      expect(r.stderr).toContain("The keeper was NOT restarted");
      expect(r.stdout).not.toContain("saved the keeper's log");
      expect(recreates()).toBe(0);
      expect(existsSync(recreatePending())).toBe(true);
      // A run where docker cannot say whether the keeper is running keeps the note and stops: the keeper may still run old settings.
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) exit 1 ;; esac\nexit 0');
      expect(install().code).toBe(75);
      expect(recreates()).toBe(0);
      expect(existsSync(recreatePending())).toBe(true);
      // keeper.json now matches what a run renders, so only the note makes the next run recreate.
      keeperIsRunning();
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
      expect(existsSync(recreatePending())).toBe(false);
      expect(readdirSync(keeperLogDir()).filter((f) => f.startsWith("keeper-before-recreate-"))).not.toHaveLength(0);
    }, 60_000);

    it("writes the recreate note and stops before starting the keeper when docker cannot say whether it runs, so the next run recreates it", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) exit 1 ;; esac\nexit 0');
      const plainUps = () => (calls().match(/keeper\.env up -d$/gm) ?? []).length;
      const upsBefore = plainUps();
      const r = install();
      expect(r.code).toBe(75);
      expect(r.stderr).toContain("stopped before starting or restarting it");
      // No `up -d` at all: compose would recreate a keeper whose settings changed, discarding its unsaved log.
      expect(plainUps()).toBe(upsBefore);
      expect(recreates()).toBe(0);
      expect(existsSync(recreatePending())).toBe(true);
      // keeper.json no longer differs, but the note makes this run ask again and recreate.
      keeperIsRunning();
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
      expect(existsSync(recreatePending())).toBe(false);
    }, 60_000);

    it("clears the recreate note once the keeper is recreated, even when a later step fails", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      // The keeper is recreated, then bringing the rest of its compose up fails.
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; *"keeper.env up -d") exit 1 ;; esac\nexit 0');
      const r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain("the keeper did not come up");
      expect(recreates()).toBe(1);
      expect(existsSync(recreatePending())).toBe(false);
      // The next run does not recreate the keeper again: nothing is owed.
      keeperIsRunning();
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
    }, 60_000);

    it("refuses to write the recreate note or the log through a symbolic link", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      keeperIsRunning();
      const elsewhere = join(dir, "elsewhere.txt");
      writeFileSync(elsewhere, "keep me\n");
      symlinkSync(elsewhere, recreatePending());
      let r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain("is a symbolic link");
      expect(readFileSync(elsewhere, "utf8")).toBe("keep me\n");
      // A real note this time, so the run still owes the keeper a restart.
      rmSync(recreatePending()); writeFileSync(recreatePending(), "");
      mkdirSync(join(dir, "logs-elsewhere"));
      mkdirSync(dirname(keeperLogDir()), { recursive: true });
      symlinkSync(join(dir, "logs-elsewhere"), keeperLogDir());
      r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain(`${keeperLogDir()} is a symbolic link`);
      expect(readdirSync(join(dir, "logs-elsewhere"))).toEqual([]);
      expect(recreates()).toBe(0);
      // A dangling link as the note is refused too, also when docker cannot say whether the keeper runs.
      rmSync(keeperLogDir()); rmSync(recreatePending());
      symlinkSync(join(dir, "nowhere"), recreatePending());
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) exit 1 ;; esac\nexit 0');
      r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain(`${recreatePending()} is a symbolic link`);
      expect(existsSync(join(dir, "nowhere"))).toBe(false);
    }, 60_000);

    it("refuses a hard-linked recreate note and writes nothing through it", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      keeperIsRunning();
      const elsewhere = join(dir, "elsewhere.txt");
      writeFileSync(elsewhere, "keep me\n");
      linkSync(elsewhere, recreatePending());
      const r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain("not a plain file with a single name");
      expect(readFileSync(elsewhere, "utf8")).toBe("keep me\n");
      expect(recreates()).toBe(0);
    }, 60_000);

    it("refuses a bad recreate note before saving new settings, so removing it and running again still restarts the keeper", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      expect(install().code).toBe(0);
      keeperIsRunning();
      const elsewhere = join(dir, "elsewhere.txt");
      writeFileSync(elsewhere, "keep me\n");
      linkSync(elsewhere, recreatePending());
      // The settings need rewriting this run (the same settings in a compact layout count as a change).
      writeFileSync(keeperConfigPath(), JSON.stringify(readKeeperConfig()));
      const before = readFileSync(keeperConfigPath(), "utf8");
      const refused = install();
      expect(refused.code).toBe(78);
      expect(readFileSync(keeperConfigPath(), "utf8")).toBe(before);
      unlinkSync(recreatePending());
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
    }, 60_000);

    it("records the keeper's container id, keeps a stored id, and does not restart again after a cut-off run", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      // The log cannot be read, so the run stops after writing the note: it holds the running id.
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; *" logs --no-color lares-keeper"*) exit 1 ;; esac\nexit 0');
      expect(install().code).toBe(78);
      expect(readFileSync(recreatePending(), "utf8").trim()).toBe("abc123");
      // A stopped run that changed nothing, with the same container, keeps the stored id.
      expect(install().code).toBe(78);
      expect(readFileSync(recreatePending(), "utf8").trim()).toBe("abc123");
      // A run that changes the settings again owes a new restart, from the container running now: the note takes that id,
      // so a later unchanged run cannot take the first restart for proof that these settings were applied.
      // The renderer keeps the settings but rewrites the file in its own layout, so a compact copy counts as a change.
      writeFileSync(keeperConfigPath(), JSON.stringify(readKeeperConfig()));
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo def456 ;; *" logs --no-color lares-keeper"*) exit 1 ;; esac\nexit 0');
      expect(install().code).toBe(78);
      expect(readFileSync(recreatePending(), "utf8").trim()).toBe("def456");
      expect(recreates()).toBe(0);
      // The keeper now has another id and nothing changed: the restart already happened, so the note goes and nothing restarts.
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo zzz999 ;; esac\nexit 0');
      expect(install().code).toBe(0);
      expect(recreates()).toBe(0);
      expect(existsSync(recreatePending())).toBe(false);
    }, 60_000);

    it("refuses a linked recreate note on the first run even when the keeper is stopped, before starting it", () => {
      expect(install().code).toBe(0);
      const elsewhere = join(dir, "elsewhere.txt");
      writeFileSync(elsewhere, "keep me\n");
      symlinkSync(elsewhere, recreatePending());
      // docker answers, and no keeper is running: before, this run started it and left the link behind.
      const r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain(`${recreatePending()} is a symbolic link`);
      expect(r.stderr).toContain("the keeper has not been touched");
      expect(readFileSync(elsewhere, "utf8")).toBe("keep me\n");
      expect(recreates()).toBe(0);
      // Once the link is removed, the run goes through.
      rmSync(recreatePending());
      expect(install().code).toBe(0);
      expect(existsSync(recreatePending())).toBe(false);
    }, 60_000);

    it("stops without recreating the keeper when its log folder cannot be written", () => {
      expect(install().code).toBe(0);
      setRuntime("google", google());
      keeperIsRunning();
      // A plain file where the log folder should be: the folder cannot be made, so no log is written.
      mkdirSync(dirname(keeperLogDir()), { recursive: true });
      writeFileSync(keeperLogDir(), "not a folder\n");
      const r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain(`the keeper's log could not be saved to ${keeperLogDir()}/keeper-before-recreate-`);
      expect(r.stderr).toContain(`make ${keeperLogDir()} writable`);
      expect(calls()).not.toMatch(/logs --no-color lares-keeper/);
      expect(recreates()).toBe(0);
    }, 60_000);

    it("mounts exactly the Google files its settings name, read-only, at the same path", () => {
      expect(install().code).toBe(0);
      expect(existsSync(personalCompose())).toBe(false);
      expect(keeperEnv().COMPOSE_FILE).not.toContain("personal");
      const block = google();
      setRuntime("google", block);
      expect(install().code).toBe(0);
      const wanted = [block.tokenKeyFile, block.clients.work.clientIdFile, block.clients.work.clientSecretFile].sort();
      expect(overrideMounts().map((m) => m.source)).toEqual(wanted);
      for (const mount of overrideMounts()) {
        expect(mount).toEqual({ type: "bind", source: mount.source, target: mount.source, read_only: true, bind: { create_host_path: false } });
      }
      expect(keeperEnv().COMPOSE_FILE).toBe(`"${join(prefix, "opt", "lares", "compose.lares-keeper.yaml")}:${join(prefix, "opt", "lares", "compose.lares-keeper-vault.yaml")}:${personalCompose()}"`);
      // Every path the tool-managed block names is a mount target, so the keeper can open it.
      const paths = [block.tokenKeyFile, block.clients.work.clientIdFile, block.clients.work.clientSecretFile];
      const targets = overrideMounts().map((m) => m.target);
      for (const path of paths) expect(targets, `${path} is named in keeper.json but not mounted`).toContain(path);
      // And the block is removed again: no block, no override, no entry in the saved selection.
      setRuntime("google", undefined);
      expect(install().code).toBe(0);
      expect(existsSync(personalCompose())).toBe(false);
      expect(keeperEnv().COMPOSE_FILE).not.toContain("personal");
      // Three whole installer runs, as the case above: near 19 s on a CI runner.
    }, 60_000);

    it("mounts the Microsoft files the same way", () => {
      expect(install().code).toBe(0);
      google();
      const names = ["ms-tenant", "ms-id", "ms-secret", "token-enc-key"];
      const [tenantIdFile, clientIdFile, clientSecretFile, tokenKeyFile] = names.map((n) => join(secretsDir(), n));
      for (const f of [tenantIdFile!, clientIdFile!, clientSecretFile!]) writeFileSync(f, "fixture\n");
      const microsoft = { tenantIdFile, clientIdFile, clientSecretFile, tokenKeyFile };
      setRuntime("microsoft", microsoft);
      expect(install().code).toBe(0);
      expect(readKeeperConfig().lifecycle.runtime.microsoft).toEqual(microsoft);
      expect(overrideMounts().map((m) => m.target).sort()).toEqual([tenantIdFile, clientIdFile, clientSecretFile, tokenKeyFile].sort());
    });

    it("refuses before changing anything when a named Google file is missing, linked or outside the secrets folder", () => {
      expect(install().code).toBe(0);
      const block = google();
      setRuntime("google", block);
      const before = readFileSync(keeperConfigPath(), "utf8");
      const outside = join(dir, "elsewhere-secret");
      writeFileSync(outside, "fixture\n");
      for (const [label, change, path] of [
        ["missing", () => rmSync(block.clients.work.clientSecretFile), block.clients.work.clientSecretFile],
        ["linked", () => { rmSync(block.clients.work.clientSecretFile, { force: true }); symlinkSync(outside, block.clients.work.clientSecretFile); }, block.clients.work.clientSecretFile],
        ["outside", () => { rmSync(block.clients.work.clientSecretFile, { force: true }); writeFileSync(block.clients.work.clientSecretFile, "fixture\n"); setRuntime("google", { ...block, tokenKeyFile: outside }); }, outside],
      ] as const) {
        change();
        const after = readFileSync(keeperConfigPath(), "utf8");
        const r = install();
        expect(r.code, label).toBe(78);
        expect(r.stderr, label).toContain(path);
        expect(readFileSync(keeperConfigPath(), "utf8"), label).toBe(after);
        expect(existsSync(personalCompose()), label).toBe(false);
      }
      expect(before).toContain(block.tokenKeyFile);
      // Four whole installer runs: about 10 seconds on a quiet machine, before and after the
      // agent-store step and the update lock were added (measured), so a slow runner reaches 20.
    }, 60_000);

    it("preserves explicit Microsoft-only runtime settings on installer rerun", () => {
      expect(install().code).toBe(0);
      google();
      const microsoft = {
        tenantIdFile: join(secretsDir(), "ms-tenant"), clientIdFile: join(secretsDir(), "ms-id"),
        clientSecretFile: join(secretsDir(), "ms-secret"), tokenKeyFile: join(secretsDir(), "token-enc-key"),
      };
      for (const f of [microsoft.tenantIdFile, microsoft.clientIdFile, microsoft.clientSecretFile]) writeFileSync(f, "fixture\n");
      setRuntime("microsoft", microsoft); keeperIsRunning();
      expect(install().code).toBe(0); expect(readKeeperConfig().lifecycle.runtime.microsoft).toEqual(microsoft); expect(recreates()).toBe(1);
      expect(install().code).toBe(0); expect(recreates()).toBe(1);
      // Three whole installer runs, so it sits as close to 20 seconds as the case above on a slow runner.
    }, 60_000);

    it("restarts a running keeper when its settings changed", () => {
      expect(install().code).toBe(0);
      keeperIsRunning();
      putCalendar();
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
      expect(at(/--force-recreate lares-keeper/)).toBeLessThan(
        calls().lastIndexOf("docker compose --env-file "),
      );
    });

    it("does not recreate a keeper that is not running", () => {
      expect(install().code).toBe(0);
      putCalendar();
      expect(install().code).toBe(0);
      expect(recreates()).toBe(0);
    });

    it("refuses to overwrite a keeper.json it cannot read, and leaves it as it was", () => {
      expect(install().code).toBe(0);
      writeFileSync(keeperConfigPath(), "{ not json");
      const r = install();
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/not valid JSON/);
      expect(readFileSync(keeperConfigPath(), "utf8")).toBe("{ not json");
    });
  });

  // The server helper (ops/host-helper-on.sh). The check for systemd is below the prefix, so only a case that makes
  // run/systemd/system there ever reaches (a stub of) systemctl for it.
  describe("the server helper", () => {
    const helperDir = () => join(prefix, "run", "lares-host-helper");
    const unit = (name: string) => join(prefix, "etc", "systemd", "system", name);
    const committed = (name: string) => readFileSync(join(here, "..", "ops", name), "utf8");
    const helperEnv = () => [keeperEnv().LARES_HOST_HELPER_DIR, keeperEnv().LARES_HOST_HELPER_TARGET];
    const INERT = ["/dev/null", "/run/lares-unused-host-helper"];
    const recreates = () => (calls().match(/up -d --force-recreate lares-keeper/g) ?? []).length;
    const helperSystemctl = () => calls().split("\n").filter((l) => /^systemctl .*lares-host-helper/.test(l) && !/ is-(active|enabled) /.test(l));
    const savedLogs = () => {
      const folder = join(prefix, "var", "log", "lares");
      return existsSync(folder) ? readdirSync(folder).filter((f) => f.startsWith("keeper-before-recreate-")) : [];
    };
    const withSystemd = (enable = `touch "${dir}/socket-on"`) => {
      mkdirSync(join(prefix, "run", "systemd", "system"), { recursive: true });
      stub("systemctl", `case "$*" in *"is-active --quiet lares-host-helper.service") exit 3 ;; is-*) [ -f "${dir}/socket-on" ]; exit ;; "enable --now lares-host-helper.socket") ${enable} ;; esac\nexit 0`);
    };
    /** A keeper that is running with `source` mounted as the helper's folder; a recreate gives it what keeper.env says. */
    const keeperRuns = (source = "", logs = "echo keeper-log-line") => {
      writeFileSync(join(dir, "mounted"), source);
      stub("docker", `case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; "inspect "*lares-host-helper*) cat "${dir}/mounted" ;; ` +
        `*" logs --no-color lares-keeper"*) ${logs} ;; ` +
        `*"--force-recreate lares-keeper"*) sed -n 's/^LARES_HOST_HELPER_DIR=//p' "${keeperEnvPath()}" | grep -v /dev/null > "${dir}/mounted" ;; esac\nexit 0`);
    };

    it("a new install turns it on before the keeper starts, so the keeper starts once with the folder mounted", () => {
      withSystemd();
      const r = install();
      expect(r.code, r.stderr).toBe(0);
      for (const name of ["lares-host-helper.socket", "lares-host-helper.service"]) expect(readFileSync(unit(name), "utf8")).toBe(committed(name));
      expect(statSync(helperDir()).mode & 0o777).toBe(0o700);
      expect(helperEnv()).toEqual([helperDir(), "/run/lares-host-helper"]);
      expect(helperSystemctl()).toEqual(["systemctl enable --now lares-host-helper.socket"]);
      expect(at(/systemctl enable --now lares-host-helper\.socket/)).toBeLessThan(at(/docker compose --env-file \S+keeper\.env up -d/));
      expect((calls().match(/keeper\.env up -d/g) ?? []).length).toBe(1);
      expect(recreates()).toBe(0);
    });

    it("an update without it turns it on and recreates the running keeper once, its log saved first; running again changes nothing", () => {
      expect(install().code).toBe(0);
      expect(helperEnv()).toEqual(INERT);
      withSystemd();
      keeperRuns();
      const configBefore = readFileSync(keeperConfigPath(), "utf8");
      const r = install();
      expect(r.code, r.stderr).toBe(0);
      // keeper.json is the same, so the mount alone is what this restart is for.
      expect(readFileSync(keeperConfigPath(), "utf8")).toBe(configBefore);
      expect(helperEnv()).toEqual([helperDir(), "/run/lares-host-helper"]);
      expect(recreates()).toBe(1);
      expect(savedLogs()).toHaveLength(1);
      expect(readFileSync(join(prefix, "var", "log", "lares", savedLogs()[0]!), "utf8")).toBe("keeper-log-line\n");
      expect(at(/logs --no-color lares-keeper/)).toBeLessThan(at(/--force-recreate lares-keeper/));
      const envBefore = readFileSync(keeperEnvPath(), "utf8");
      const inode = statSync(unit("lares-host-helper.socket")).ino;
      writeFileSync(log, "");
      expect(install().code).toBe(0);
      expect(helperSystemctl()).toEqual([]);
      expect(recreates()).toBe(0);
      expect(savedLogs()).toHaveLength(1);
      expect(readFileSync(keeperEnvPath(), "utf8")).toBe(envBefore);
      expect(statSync(unit("lares-host-helper.socket")).ino).toBe(inode);
    }, 60_000);

    it("an update with it on refreshes a unit file that changed and leaves the keeper alone", () => {
      withSystemd();
      expect(install().code).toBe(0);
      keeperRuns(helperDir());
      writeFileSync(unit("lares-host-helper.service"), "[Unit]\nDescription=older\n");
      writeFileSync(log, "");
      expect(install().code).toBe(0);
      expect(readFileSync(unit("lares-host-helper.service"), "utf8")).toBe(committed("lares-host-helper.service"));
      expect(calls()).toContain("systemctl daemon-reload");
      expect(helperSystemctl()).toEqual([]);
      // A running socket takes changed settings only when it is restarted.
      writeFileSync(unit("lares-host-helper.socket"), "[Socket]\n");
      expect(install().code).toBe(0);
      expect(helperSystemctl()).toEqual(["systemctl restart lares-host-helper.socket"]);
      expect(recreates()).toBe(0);
    }, 60_000);

    it("recreates a keeper that was left without the mount although keeper.env already names it", () => {
      withSystemd();
      expect(install().code).toBe(0);
      expect(helperEnv()[0]).toBe(helperDir());
      keeperRuns(""); // as `lares host-helper enable`, or a run that was cut off, leaves it
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
      expect(savedLogs()).toHaveLength(1);
    }, 60_000);

    it("saves the log first when a release changes the keeper's compose file on a server that has the helper", () => {
      withSystemd();
      expect(install().code).toBe(0);
      keeperRuns(helperDir());
      writeFileSync(join(prefix, "opt", "lares", "compose.lares-keeper.yaml"), "services: {}\n");
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
      expect(savedLogs()).toHaveLength(1);
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
    }, 60_000);

    it("lets docker make the folder again, so a missing one after a server restart cannot stop the keeper", () => {
      const volumes = parse(readFileSync(COMMITTED_KEEPER_COMPOSE, "utf8")).services["lares-keeper"].volumes as any[];
      const mount = volumes.find((v) => typeof v === "object" && String(v.source).includes("LARES_HOST_HELPER_DIR"));
      expect(mount).toMatchObject({ read_only: true, bind: { create_host_path: true } });
    });

    it("does not recreate the keeper when its log cannot be saved, and does it on the next run", () => {
      expect(install().code).toBe(0);
      withSystemd();
      keeperRuns("", "exit 1");
      const upsBefore = (calls().match(/keeper\.env up -d/g) ?? []).length;
      const r = install();
      expect(r.code).toBe(78);
      expect(r.stderr).toContain("The keeper was NOT restarted");
      expect((calls().match(/keeper\.env up -d/g) ?? []).length).toBe(upsBefore);
      keeperRuns();
      expect(install().code).toBe(0);
      expect(recreates()).toBe(1);
    }, 60_000);

    it("stops before touching the keeper when docker cannot say what it has mounted, and owes no restart for it", () => {
      withSystemd();
      expect(install().code).toBe(0);
      stub("docker", 'case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; "inspect "*lares-host-helper*) exit 1 ;; esac\nexit 0');
      const upsBefore = (calls().match(/keeper\.env up -d/g) ?? []).length;
      expect(install().code).toBe(75);
      expect((calls().match(/keeper\.env up -d/g) ?? []).length).toBe(upsBefore);
      keeperRuns(helperDir());
      expect(install().code).toBe(0);
      expect(recreates()).toBe(0);
    }, 60_000);

    it.each([
      ["the server does not run systemd", () => {}, "does not run systemd"],
      ["systemd cannot start the socket", () => withSystemd("exit 1"), "could not start lares-host-helper.socket"],
    ])("still finishes when %s, says what will not work, and keeps the inert mount", (_name, setUp, reason) => {
      setUp();
      const r = install();
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain(reason);
      expect(r.stdout).toContain("the console cannot list models");
      expect(r.stdout).not.toMatch(/main AI key|and AI keys/);
      expect(r.stdout).toContain("sudo lares host-helper enable");
      expect(helperEnv()).toEqual(INERT);
      expect(calls()).toMatch(/keeper\.env up -d/);
    });

    it("a dry run says it would turn it on, and changes nothing", () => {
      withSystemd();
      const r = run(["--release", releaseFile, "--dry-run"]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("would turn on the server helper");
      expect(existsSync(helperDir())).toBe(false);
      expect(existsSync(unit("lares-host-helper.socket"))).toBe(false);
      expect(helperSystemctl()).toEqual([]);
      expect(calls()).not.toContain("daemon-reload");
    });
  });
});
