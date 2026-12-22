// get-lares.sh and the `lares` wrapper, driven with `curl` and `docker` stubs on PATH and a temp
// --prefix. The docker stub "unpacks" a fake engine tree (stub install/update/rollback scripts that
// log their arguments, plus the REAL get-lares.sh and lares) so the real wrapper logic runs end to end.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, chmodSync, rmSync, existsSync,
  realpathSync,
  copyFileSync, readlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

vi.setConfig({ testTimeout: 30_000 });

const OPS = join(dirname(fileURLToPath(import.meta.url)), "..", "ops");
const GET = join(OPS, "get-lares.sh");
const RC11 = "2026-10-19-rc.11";
const RC12 = "2026-10-20-rc.12";
const KEEPER = `ghcr.io/example/lares-keeper@sha256:${"b".repeat(64)}`;
const KEEPER12 = `ghcr.io/example/lares-keeper@sha256:${"c".repeat(64)}`;

const releaseJson = (name: string, keeper: string) =>
  JSON.stringify({ release: name, images: { "lares-keeper": keeper, caddy: `docker.io/library/caddy@sha256:${"d".repeat(64)}` }, migrations: {}, breaking: [] });

let dir: string, bin: string, prefix: string, log: string, served: string, fake: string;

function stub(name: string, body: string) {
  const p = join(bin, name);
  writeFileSync(p, `#!/usr/bin/env bash\nprintf '%s %s\\n' "${name}" "$*" >> "$STUB_LOG"\n${body}\n`);
  chmodSync(p, 0o755);
}
function script(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> "$STUB_LOG"\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lares-getlares-")));
  bin = join(dir, "bin"); mkdirSync(bin);
  prefix = join(dir, "root"); mkdirSync(prefix);
  served = join(dir, "served"); mkdirSync(served);
  fake = join(dir, "fake-engine/services/box/ops");
  log = join(dir, "stubs.log"); writeFileSync(log, "");
  writeFileSync(join(served, `${RC11}.json`), releaseJson(RC11, KEEPER));
  writeFileSync(join(served, `${RC12}.json`), releaseJson(RC12, KEEPER12));
  // the fake engine: stub scripts, plus the real ones under test
  script(join(fake, "install.sh"), 'echo "${LARES_MIN_DISK_MB-unset}" > "$STUB_LOG.disk"\nif [ -n "${FAIL_INSTALL:-}" ]; then exit 1; fi\ncase " $* " in *" --dry-run "*) exit 0;; esac\ncustody="$(dirname "$0")/maintenance-custody.py"\n[ -r "$custody" ] || { echo "maintenance custody helper is missing" >&2; exit 1; }\nif [ -e "$LARES_PREFIX/var/lib/lares-maintenance" ]; then\n  python3 "$custody" validate "$LARES_PREFIX" "${LARES_SUBNET:-172.30.0.0/24}" --test-owner || exit $?\nelse\n  python3 "$custody" prepare-fresh "$LARES_PREFIX" "${LARES_SUBNET:-172.30.0.0/24}" --confirm-fresh --test-owner || exit $?\nfi\nbash "$(dirname "$0")/refresh-recovery.sh" --prefix "$LARES_PREFIX"');
  script(join(fake, "update.sh"), 'if [ -n "${FAIL_UPDATE:-}" ]; then exit 1; fi');
  script(join(fake, "rollback.sh"), 'if [ -n "${FAIL_ROLLBACK:-}" ]; then exit 3; fi');
  script(join(fake, "restore.sh"), "exit 0");
  script(join(fake, "setup-backups.sh"), "exit 0");
  writeFileSync(join(fake, "budget-commands.py"), "import os, sys\nopen(os.environ['STUB_LOG'], 'a').write('budget-commands.py ' + ' '.join(sys.argv[1:]) + '\\n')\nsys.exit(78 if os.environ.get('FAIL_REFRESH') else 0)\n");
  writeFileSync(join(fake, "backup.sh"), "# new backup script\n");
  for(const name of ["prune-images.sh","export.sh","backup-verify.sh","restore-drill.sh","vault-storage.sh","refresh-recovery.sh","maintenance-custody.py","move-policy.sh","lares-backup.service","lares-backup.timer","lares-backup-verify.service","lares-backup-verify.timer","lares-restore-drill.service","lares-restore-drill.timer"])copyFileSync(join(OPS,name),join(fake,name));

  copyFileSync(GET, join(fake, "get-lares.sh")); chmodSync(join(fake, "get-lares.sh"), 0o755);
  copyFileSync(join(OPS, "lares"), join(fake, "lares")); chmodSync(join(fake, "lares"), 0o755);
  for (const name of ["engine-run.sh", "host-helper-on.sh", "lares-host-helper.socket", "lares-host-helper.service"]) copyFileSync(join(OPS, name), join(fake, name));
  // curl: serves <served>/<basename of url>, or fails
  stub("curl",
    'out=""; url=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac; done\n' +
    '[ -z "${FAIL_CURL:-}" ] || exit 22\nf="$SERVED/$(basename "$url")"\n[ -f "$f" ] || exit 22\ncp "$f" "$out"');
  // docker: pull may fail; the unpack `run` copies the fake engine into the directory mounted at /out
  stub("docker",
    'case "$1" in\n  info|compose) exit 0 ;;\n  pull) [ -z "${FAIL_PULL:-}" ] || { echo "denied" >&2; exit 1; }; exit 0 ;;\n' +
    '  run) out=""; a=("$@"); for ((i=0;i<${#a[@]};i++)); do [ "${a[i]}" = -v ] && case "${a[i+1]}" in *:/out) out="${a[i+1]%:/out}";; esac; done\n' +
    '       if [ -n "$out" ]; then [ -z "${FAIL_UNPACK:-}" ] || exit 1; n=${a[${#a[@]}-2]}; d=${a[${#a[@]}-1]}\n' +
    '         mkdir -p "$out/$n"; cp -R "$FAKE_ENGINE/." "$out/$n/"; echo "$d" > "$out/$n/services/box/engine-image"; fi; exit 0 ;;\nesac\nexit 0');
  stub("id", 'echo "${FAKE_UID:-0}"');
  stub("systemctl", "exit 0");stub("chown", "exit 0");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const baseEnv = (extra: Record<string, string> = {}) => ({
  PATH: `${bin}:/usr/bin:/bin`, STUB_LOG: log, SERVED: served, FAKE_ENGINE: join(dir, "fake-engine"),
  LARES_PREFIX: prefix, LARES_MAINTENANCE_TESTING: "1", HOME: dir, TMPDIR: dir, ...extra,
});
function run(file: string, args: string[], extra: Record<string, string> = {}) {
  try {
    const stdout = execFileSync("/bin/bash", [file, ...args], { encoding: "utf8", env: baseEnv(extra), stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}
const get = (args: string[], extra: Record<string, string> = {}) => run(GET, ["--prefix", prefix, ...args], extra);
const lares = (args: string[], extra: Record<string, string> = {}) => run(join(prefix, "usr/local/bin/lares"), args, extra);
const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
const root = () => join(prefix, "opt/lares");
const current = () => readlinkSync(join(root(), "current"));
/** What is on disk under the prefix (the temp directory itself holds the stubs and logs, not the prefix). */
const prefixEntries = () => readdirSync(prefix);

describe("get-lares.sh", () => {
  it("downloads the named release, pulls its keeper by digest, unpacks it and hands over to install.sh", () => {
    const r = get(["--release", RC11]);
    expect(r.code, r.stderr).toBe(0);
    const c = calls();
    expect(c.find((l) => l.startsWith("curl "))).toContain(`https://raw.githubusercontent.com/Heiberg-Industries/lares/main/releases/${RC11}.json`);
    expect(c).toContain(`docker pull ${KEEPER}`);
    const unpack = c.find((l) => l.startsWith("docker run "))!;
    expect(unpack).toContain("--network none");
    expect(unpack).toMatch(new RegExp(`${RC11} ${KEEPER}$`));
    const rel = join(root(), "releases", RC11);
    expect(readFileSync(join(rel, "release.json"), "utf8")).toBe(releaseJson(RC11, KEEPER));
    const inst = c.find((l) => l.startsWith("install.sh "))!;
    expect(inst).toContain(`--release ${rel}/release.json`);
    expect(inst).toContain(`--prefix ${prefix}`);
    expect(current()).toBe(`releases/${RC11}`);
    expect(readlinkSync(join(prefix, "usr/local/bin/lares"))).toBe(join(root(), "current/services/box/ops/lares"));
  });

  it("passes every other argument on to install.sh unchanged", () => {
    const r = get(["--release", RC11, "--yes", "--domain", "example.com"]);
    expect(r.code, r.stderr).toBe(0);
    expect(calls().find((l) => l.startsWith("install.sh "))).toMatch(/--yes --domain example\.com$/);
  });

  it("with a failed pull says so plainly and writes nothing", () => {
    const r = get(["--release", RC11], { FAIL_PULL: "1" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/could not download the Lares engine image/);
    expect(r.stderr).toMatch(/nothing was changed/i);
    expect(prefixEntries()).toEqual([]);
    expect(calls().some((l) => l.startsWith("install.sh "))).toBe(false);
  });

  it("with a failed download of the release file writes nothing", () => {
    const r = get(["--release", RC11], { FAIL_CURL: "1" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/could not download the release file/);
    expect(prefixEntries()).toEqual([]);
  });

  it("is safe to run again", () => {
    expect(get(["--release", RC11]).code).toBe(0);
    const r = get(["--release", RC11]);
    expect(r.code, r.stderr).toBe(0);
    expect(current()).toBe(`releases/${RC11}`);
    expect(readdirSync(join(root(), "releases"))).toEqual([RC11]);
    expect(calls().filter((l) => l.startsWith("install.sh ")).length).toBe(2);
  });

  it("does not switch to the release when install.sh fails", () => {
    const r = get(["--release", RC11], { FAIL_INSTALL: "1" });
    expect(r.code).not.toBe(0);
    expect(existsSync(join(root(), "current"))).toBe(false);
    expect(existsSync(join(prefix, "usr/local/bin/lares"))).toBe(false);
  });

  it("--dry-run changes nothing under the prefix and still asks install.sh for a dry run", () => {
    const r = get(["--release", RC11, "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(prefixEntries()).toEqual([]);
    expect(calls().find((l) => l.startsWith("install.sh "))).toContain("--dry-run");
  });

  it("accepts only a full, exact release name", () => {
    for (const bad of ["rc.11", "latest", "../2026-10-19-rc.11", "2026-10-19-rc.11.json", "2026-10-19-rc.11/x"]) {
      const r = get(["--release", bad]);
      expect(r.code, bad).toBe(64);
      expect(r.stderr, bad).toMatch(/full release name/);
    }
    expect(calls()).toEqual([]);
  });

  it("refuses a release file whose own name differs, or whose keeper is not a ghcr.io digest", () => {
    writeFileSync(join(served, `${RC11}.json`), releaseJson(RC12, KEEPER));
    expect(get(["--release", RC11]).stderr).toMatch(/names itself/);
    writeFileSync(join(served, `${RC11}.json`), releaseJson(RC11, "ghcr.io/example/lares-keeper:latest"));
    expect(get(["--release", RC11]).stderr).toMatch(/digest/);
    writeFileSync(join(served, `${RC11}.json`), releaseJson(RC11, `docker.io/example/lares-keeper@sha256:${"b".repeat(64)}`));
    expect(get(["--release", RC11]).stderr).toMatch(/digest/);
    expect(calls().some((l) => l.startsWith("docker pull"))).toBe(false);
    expect(prefixEntries()).toEqual([]);
  });

  it("--release-file uses a local file and downloads nothing", () => {
    const f = join(dir, "local.json"); writeFileSync(f, releaseJson(RC11, KEEPER));
    const r = get(["--release-file", f]);
    expect(r.code, r.stderr).toBe(0);
    expect(calls().some((l) => l.startsWith("curl "))).toBe(false);
  });

  it("reports every problem in one pass, and writes nothing", () => {
    stub("docker", "exit 1");
    const r = get(["--release", RC11], { FAKE_UID: "1000" });
    expect(r.code).toBe(77);
    expect(r.stderr).toMatch(/root/);
    expect(r.stderr).toMatch(/docker/);
    expect(prefixEntries()).toEqual([]);
  });

  it("--fetch-only unpacks and stops before install.sh", () => {
    const r = get(["--release", RC11, "--fetch-only"]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(join(root(), "releases", RC11, "release.json"))).toBe(true);
    expect(existsSync(join(root(), "current"))).toBe(false);
    expect(calls().some((l) => l.startsWith("install.sh "))).toBe(false);
  });
});

describe("lares", () => {
  beforeEach(() => { expect(get(["--release", RC11]).code).toBe(0); writeFileSync(log, ""); });
  const names = () => calls().map((l) => l.split(" ")[0]);

  it("update fetches the release, runs update.sh then install.sh --yes, and only then switches current", () => {
    const r = lares(["update", "--release", RC12, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    const rel = join(root(), "releases", RC12);
    const c = calls();
    const u = c.findIndex((l) => l.startsWith("update.sh "));
    const i = c.findIndex((l) => l.startsWith("install.sh "));
    expect(u).toBeGreaterThanOrEqual(0);
    expect(i).toBeGreaterThan(u);
    expect(c[u]).toBe(`update.sh --release ${rel}/release.json --yes`);
    expect(c[i]).toBe(`install.sh --yes --release ${rel}/release.json`);
    expect(c).toContain(`docker pull ${KEEPER12}`);
    expect(current()).toBe(`releases/${RC12}`);
    // Last, from the new release: running agents move onto its software.
    const refreshed = c.findIndex((l) => l.startsWith("budget-commands.py "));
    expect(refreshed).toBeGreaterThan(i);
    expect(c[refreshed]).toContain(`--release ${root()}/current/release.json agent-refresh`);
    expect(r.stdout).toMatch(/restarts each running agent/);
    // Then old release images go, keeping this release and the one before it.
    expect(c.map((l) => l.startsWith("docker ps -a -q")).lastIndexOf(true)).toBeGreaterThan(refreshed);
    expect(r.stdout).toMatch(/no old release images to remove/);
  });

  it("cleans old release images before fetching, and the refresh step does not apply the fresh-install disk rule", () => {
    const r = lares(["update", "--release", RC12, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    const c = calls();
    const firstPrune = c.findIndex((l) => l.startsWith("docker ps -a -q"));
    expect(firstPrune).toBeGreaterThanOrEqual(0);
    expect(firstPrune).toBeLessThan(c.findIndex((l) => l.startsWith("docker pull")));
    expect(readFileSync(`${log}.disk`, "utf8").trim()).toBe("0");
  });

  it("refuses before update.sh and changes nothing when the new images do not fit", () => {
    // image inspect fails: the new release's images are not on the box yet
    stub("docker", 'case "$1" in\n  image) exit 1 ;;\n  pull) exit 0 ;;\n  run) out=""; a=("$@"); for ((i=0;i<${#a[@]};i++)); do [ "${a[i]}" = -v ] && case "${a[i+1]}" in *:/out) out="${a[i+1]%:/out}";; esac; done\n       if [ -n "$out" ]; then n=${a[${#a[@]}-2]}; d=${a[${#a[@]}-1]}; mkdir -p "$out/$n"; cp -R "$FAKE_ENGINE/." "$out/$n/"; echo "$d" > "$out/$n/services/box/engine-image"; fi; exit 0 ;;\n  *) exit 0 ;;\nesac');
    const r = lares(["update", "--release", RC12, "--yes"], { LARES_UPDATE_MIN_FREE_MB: "999999999" });
    expect(r.stderr).toMatch(/not enough room to update to .*needs about 999999999 MB free.* MB is free/);
    expect(r.code).toBe(78);
    expect(names()).not.toContain("update.sh");
    expect(names()).not.toContain("install.sh");
    // Refused before anything was pulled or unpacked.
    expect(calls().some((l) => l.startsWith("docker pull"))).toBe(false);
    expect(current()).toBe(`releases/${RC11}`);
  });

  it("running the same update again after its last step was left undone runs only the steps after the update, and leaves the update record alone", () => {
    expect(lares(["update", "--release", RC12, "--yes"]).code).toBe(0);
    // The note an interrupted access-rules step leaves behind.
    writeFileSync(join(prefix, "var/lib/lares-maintenance/custody/reload-pending"), "", { mode: 0o600 });
    // The reload itself needs a database; stand in for that script and note that it ran.
    const moveScript = join(fake, "move-policy.sh");
    writeFileSync(moveScript, `#!/bin/bash\necho "move-policy.sh $*" >> "$STUB_LOG"\nrm -f "${prefix}/var/lib/lares-maintenance/custody/reload-pending"\n`);
    writeFileSync(log, "");
    const again = lares(["update", "--release", RC12, "--yes"]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/already on 2026-10-20-rc\.12, so only the steps after the update run again/);
    expect(names()).not.toContain("update.sh");
    expect(names()).not.toContain("install.sh");
    expect(names()).toContain("move-policy.sh");
    expect(names()).toContain("budget-commands.py");
  });

  it("a finished update leaves no note, and a stopped one resumes the steps after the link even when the access rules are done", () => {
    expect(lares(["update", "--release", RC12, "--yes"]).code).toBe(0);
    expect(existsSync(join(root(), "post-update-pending"))).toBe(false);
    // Killed after the access rules were done but before the agents were refreshed.
    writeFileSync(join(root(), "post-update-pending"), `${RC12}\n`);
    writeFileSync(log, "");
    const again = lares(["update", "--release", RC12, "--yes"]);
    expect(again.code, again.stderr).toBe(0);
    expect(names()).not.toContain("update.sh");
    expect(names()).toContain("budget-commands.py");
    expect(existsSync(join(root(), "post-update-pending"))).toBe(false);
  });

  it("running the same update again with nothing left undone is a full update and repair, as before", () => {
    expect(lares(["update", "--release", RC12, "--yes"]).code).toBe(0);
    writeFileSync(log, "");
    const again = lares(["update", "--release", RC12, "--yes"]);
    expect(again.code, again.stderr).toBe(0);
    expect(names()).toContain("update.sh");
    expect(names()).toContain("install.sh");
  });

  it("update does not clean up images when an agent stayed behind", () => {
    const r = lares(["update", "--release", RC12, "--yes"], { FAIL_REFRESH: "1" });
    expect(r.code).toBe(78);
    // The clean-up before the update ran once; the one after the refresh did not.
    expect(calls().filter((l) => l.startsWith("docker ps -a -q")).length).toBe(1);
  });

  it("update says which agents stayed behind, after the release is already current", () => {
    const r = lares(["update", "--release", RC12, "--yes"], { FAIL_REFRESH: "1" });
    expect(r.code).toBe(78);
    expect(current()).toBe(`releases/${RC12}`);
    expect(r.stderr).toMatch(/now on 2026-10-20-rc\.12, but not every agent moved/);
    expect(r.stderr).toContain(`sudo lares update --release ${RC12}`);
    // The note stays, so that the rerun it names resumes the steps after the link.
    expect(existsSync(join(root(), "post-update-pending"))).toBe(true);
  });

  it("update --release with a failed download of the release file says so and exits 75", () => {
    const r = lares(["update", "--release", RC12, "--yes"], { FAIL_CURL: "1" });
    expect(r.stderr).toMatch(/could not download the release file for/);
    expect(r.stderr).not.toMatch(/unbound variable/);
    expect(r.code).toBe(75);
    expect(current()).toBe(`releases/${RC11}`);
  });

  it("update --release-file updates from a release file already on the server, downloading nothing", () => {
    const file = join(dir, "offline-release.json");
    writeFileSync(file, releaseJson(RC12, KEEPER12));
    const r = lares(["update", "--release-file", file, "--yes"], { FAIL_CURL: "1" });
    expect(r.code, r.stderr).toBe(0);
    const rel = join(root(), "releases", RC12);
    const c = calls();
    expect(names()).not.toContain("curl");
    expect(c).toContain(`update.sh --release ${rel}/release.json --yes`);
    expect(c).toContain(`install.sh --yes --release ${rel}/release.json`);
    expect(current()).toBe(`releases/${RC12}`);
  });

  it("update refuses --release and --release-file together, and a release file it cannot name", () => {
    const file = join(dir, "offline-release.json");
    writeFileSync(file, releaseJson(RC12, KEEPER12));
    expect(lares(["update", "--release", RC12, "--release-file", file]).code).toBe(64);
    writeFileSync(file, "{}");
    const unnamed = lares(["update", "--release-file", file]);
    expect(unnamed.code).not.toBe(0);
    expect(current()).toBe(`releases/${RC11}`);
  });

  it("update --dry-run asks update.sh for a dry run and stops there: no install.sh, current unchanged", () => {
    const r = lares(["update", "--release", RC12, "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    const c = calls();
    expect(c.find((l) => l.startsWith("update.sh "))).toContain("--dry-run");
    expect(names()).not.toContain("install.sh");
    expect(current()).toBe(`releases/${RC11}`);
    expect(existsSync(join(root(), "previous"))).toBe(false);
    expect(r.stdout).toMatch(/dry run/i);
  });

  it("still updates when the unpacked get-lares.sh has no exec bit", () => {
    chmodSync(join(root(), "releases", RC11, "services/box/ops/get-lares.sh"), 0o644);
    const r = lares(["update", "--release", RC12]);
    expect(r.code, r.stderr).toBe(0);
    expect(current()).toBe(`releases/${RC12}`);
  });

  it("does not switch current when update.sh fails, and does not run install.sh", () => {
    const r = lares(["update", "--release", RC12], { FAIL_UPDATE: "1" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/still on/i);
    expect(names()).not.toContain("install.sh");
    expect(current()).toBe(`releases/${RC11}`);
  });

  it("does not switch current when install.sh fails", () => {
    const r = lares(["update", "--release", RC12], { FAIL_INSTALL: "1" });
    expect(r.code).not.toBe(0);
    expect(names()).toContain("update.sh");
    expect(current()).toBe(`releases/${RC11}`);
  });

  it("refuses a blocked maintenance intent without switching current", () => {
    const transition = [
      "import importlib.util, os, pathlib, sys",
      "path = pathlib.Path(sys.argv[1])",
      "spec = importlib.util.spec_from_file_location('maintenance_custody_fixture', path)",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "prefix = pathlib.Path(sys.argv[2])",
      "receipt = module.validate(prefix, '172.30.0.0/24')",
      "custody = prefix / 'var/lib/lares-maintenance/custody'",
      "admission = prefix / 'var/lib/lares-maintenance/admission'",
      "module.transition(custody, admission, receipt['installationId'], receipt['epoch'], 'entering', expected_uid=os.geteuid())",
      "module.transition(custody, admission, receipt['installationId'], receipt['epoch'], 'blocked', expected_uid=os.geteuid())",
    ].join("; ");
    execFileSync("python3", ["-c", transition, join(OPS, "maintenance-custody.py"), prefix], {
      env: baseEnv(), stdio: "pipe",
    });
    const blockedIntent = readFileSync(join(prefix, "var/lib/lares-maintenance/admission/intent.json"), "utf8");

    const r = lares(["update", "--release", RC12]);
    expect(r.code).not.toBe(0);
    expect(names()).toContain("install.sh");
    expect(current()).toBe(`releases/${RC11}`);
    expect(readFileSync(join(prefix, "var/lib/lares-maintenance/admission/intent.json"), "utf8")).toBe(blockedIntent);
  });

  it("does not touch the installation when the new release cannot be fetched", () => {
    const r = lares(["update", "--release", RC12], { FAIL_PULL: "1" });
    expect(r.code).not.toBe(0);
    expect(names()).not.toContain("update.sh");
    expect(current()).toBe(`releases/${RC11}`);
  });

  it("refreshes installed recovery programs before marking an rc12-style update current", () => {
    writeFileSync(join(root(), "backup.sh"), "# old copy\n");
    const r = lares(["update", "--release", RC12]);
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(root(), "backup.sh"), "utf8")).toBe("# new backup script\n");
    expect(readFileSync(join(root(), "vault-storage.sh"), "utf8")).toBe(readFileSync(join(OPS,"vault-storage.sh"),"utf8"));
    expect(calls()).toContain("systemctl daemon-reload");
    expect(calls().some(l=>/systemctl (enable|disable)/.test(l))).toBe(false);
  });

  it("maps rollback, restore and backups to the scripts of the current release", () => {
    expect(lares(["rollback", "--yes"]).code).toBe(0);
    expect(lares(["restore", "--snapshot", "latest"]).code).toBe(0);
    expect(lares(["backups", "--dry-run"]).code).toBe(0);
    const c = calls();
    expect(c).toContain("rollback.sh --yes");
    expect(c).toContain("restore.sh --snapshot latest");
    expect(c).toContain("setup-backups.sh --dry-run");
  });

  it("doctor runs the engine's doctor in a container of the current engine image", () => {
    const secrets = join(prefix, "etc/lares/secrets");
    mkdirSync(secrets, { recursive: true });
    writeFileSync(join(secrets, "database-password"), "database-fixture");
    writeFileSync(join(secrets, "console-session-secret"), "console-fixture");
    writeFileSync(join(prefix, "etc/lares/installation.env"), "CONSOLE_ALLOWED_EMAILS=owner@example.invalid\n");
    const r = lares(["doctor"]);
    expect(r.code, r.stderr).toBe(0);
    const d = calls().find((l) => l.startsWith("docker run "))!;
    expect(d).toContain(KEEPER);
    expect(d).toContain("/app/services/box/bin/doctor.ts");
    expect(d).toContain(`${prefix}/etc/lares/secrets/database-password:${prefix}/etc/lares/secrets/database-password:ro`);
    expect(d).toContain(`${prefix}/etc/lares/installation.env:${prefix}/etc/lares/installation.env:ro`);
    expect(d).toContain(`${prefix}/etc/lares/secrets/console-session-secret:${prefix}/etc/lares/secrets/console-session-secret:ro`);
    expect(d).toContain(`DATABASE_PASSWORD_FILE=${prefix}/etc/lares/secrets/database-password`);
    expect(d).toContain(`CONSOLE_SESSION_SECRET_FILE=${prefix}/etc/lares/secrets/console-session-secret`);
    expect(d).toContain(`--installed-settings-file ${prefix}/etc/lares/installation.env`);
    expect(d).toContain("PGUSER=lares_app");
    expect(d).not.toContain(`${prefix}/etc/lares/secrets:${prefix}/etc/lares/secrets:ro`);
    expect(d).not.toMatch(/PGPASSWORD/);
  });

  it("doctor lists the containers on the host and hands the engine files, never the container runtime", () => {
    mkdirSync(join(prefix, "etc/lares"), { recursive: true });
    writeFileSync(join(prefix, "etc/lares/keeper.json"), "{}");
    writeFileSync(join(prefix, "etc/lares/keeper.json.rendered"), "{}");
    const r = lares(["doctor"]);
    expect(r.code, r.stderr).toBe(0);
    const c = calls();
    expect(c).toContain("docker ps -q");
    const d = c.find((l) => l.startsWith("docker run "))!;
    expect(d).toContain(`--release-file ${root()}/current/release.json`);
    expect(d).toContain(`--keeper-config-file ${prefix}/etc/lares/keeper.json`);
    expect(d).toContain(`--keeper-rendered-file ${prefix}/etc/lares/keeper.json.rendered`);
    expect(d).toContain("--lares-project lares");
    expect(d).toContain(`${prefix}/etc/lares/keeper.json:${prefix}/etc/lares/keeper.json:ro`);
    expect(d).not.toContain("docker.sock");
  });

  it("doctor hands the built-in gateway's provider settings over, and the provider key only to --test-model", () => {
    const etc = join(prefix, "etc/lares");
    mkdirSync(join(etc, "secrets"), { recursive: true });
    const profile = join(etc, "litellm-config.yaml.profile.json"), key = join(etc, "secrets/model-provider-key");
    writeFileSync(profile, "{}");
    writeFileSync(key, "provider-fixture");
    const run = (args: string[]) => {
      writeFileSync(log, "");
      expect(lares(args).code).toBe(0);
      return calls().find((l) => l.startsWith("docker run "))!;
    };
    const plain = run(["doctor"]);
    expect(plain).toContain(`${profile}:${profile}:ro`);
    expect(plain).toContain(`--gateway-profile-file ${profile}`);
    expect(plain).not.toContain("model-provider-key");
    const tested = run(["doctor", "--test-model"]);
    expect(tested).toContain(`${key}:${key}:ro`);
    expect(tested).toContain(`--provider-key-file ${key}`);
    // A gateway named by hand is tested as asked: its own key file is mounted, never the provider key.
    const own = join(prefix, "own-gateway-key");
    writeFileSync(own, "gateway-fixture");
    const explicit = run(["doctor", "--test-model", "--gateway", "https://gateway.example", "--alias", "lares-brain", "--key-file", own]);
    expect(explicit).toContain(`${own}:${own}:ro`);
    expect(explicit).not.toContain("model-provider-key");
  });

  it("provider-key set goes to the budget commands, and anything else is refused", () => {
    const r = lares(["provider-key", "set", "--key-file", "-"]);
    expect(r.code, r.stderr).toBe(0);
    expect(calls().find((l) => l.startsWith("budget-commands.py "))).toContain(`--release ${root()}/current/release.json provider-key-set --key-file -`);
    expect(lares(["provider-key"]).code).toBe(64);
    expect(lares(["provider-key", "remove"]).code).toBe(64);
  });

  it("notion recover goes to the budget commands, and anything else is refused", () => {
    const r = lares(["notion", "recover"]);
    expect(r.code, r.stderr).toBe(0);
    expect(calls().find((l) => l.startsWith("budget-commands.py "))).toContain(`--release ${root()}/current/release.json notion-recover`);
    expect(lares(["notion"]).code).toBe(64);
    expect(lares(["notion", "recover", "--yes"]).code).toBe(64);
    expect(lares(["notion", "disconnect"]).code).toBe(64);
  });

  describe("the server helper", () => {
    const helperDir = () => join(prefix, "run/lares-host-helper");
    const keeperEnv = () => join(prefix, "etc/lares/keeper.env");
    const systemctlCalls = () => calls().filter((l) => l.startsWith("systemctl ") && !/ is-(active|enabled) /.test(l));
    /** systemd as a server runs it: the socket is on once `enable --now` has been asked for. */
    const withSystemd = () => {
      mkdirSync(join(prefix, "run/systemd/system"), { recursive: true });
      stub("systemctl", `case "$*" in *"is-active --quiet lares-host-helper.service") exit 3 ;; is-*) [ -f "${dir}/socket-on" ] ;; enable*) touch "${dir}/socket-on" ;; esac`);
    };
    const keeperMounts = (source: string) =>
      stub("docker", `case "$*" in *" ps -q lares-keeper"*) echo abc123 ;; "inspect "*lares-host-helper*) echo "${source}" ;; esac\nexit 0`);
    const doctorWord = () => {
      writeFileSync(log, "");
      expect(lares(["doctor"]).code).toBe(0);
      return / --host-helper (\S+)/.exec(calls().find((l) => l.startsWith("docker run ") && l.includes("bin/doctor.ts"))!)?.[1];
    };
    beforeEach(() => {
      mkdirSync(join(prefix, "etc/lares"), { recursive: true });
      writeFileSync(keeperEnv(), "LARES_ROOT=/x\nLARES_HOST_HELPER_DIR=/dev/null\nLARES_HOST_HELPER_TARGET=/run/lares-unused-host-helper\n");
      writeFileSync(log, "");
    });

    it("enable turns it on, tells the keeper's settings, says how to finish, and changes nothing the second time", () => {
      withSystemd();
      const r = lares(["host-helper", "enable"]);
      expect(r.code, r.stderr).toBe(0);
      expect(systemctlCalls()).toEqual(["systemctl daemon-reload", "systemctl enable --now lares-host-helper.socket"]);
      expect(existsSync(helperDir())).toBe(true);
      const env = readFileSync(keeperEnv(), "utf8");
      expect(env).toBe(`LARES_ROOT=/x\nLARES_HOST_HELPER_DIR=${helperDir()}\nLARES_HOST_HELPER_TARGET=/run/lares-host-helper\n`);
      expect(r.stdout).toContain(`sudo lares update --release ${RC11}`);
      writeFileSync(log, "");
      keeperMounts(helperDir());
      const again = lares(["host-helper", "enable"]);
      expect(again.code, again.stderr).toBe(0);
      expect(again.stdout).toContain("the keeper can reach it");
      expect(systemctlCalls()).toEqual([]);
      expect(readFileSync(keeperEnv(), "utf8")).toBe(env);
    });

    it("enable refuses on a server without systemd, and leaves the keeper's settings alone", () => {
      const before = readFileSync(keeperEnv(), "utf8");
      const r = lares(["host-helper", "enable"]);
      expect(r.code).toBe(78);
      expect(r.stderr).toContain("does not run systemd");
      expect(readFileSync(keeperEnv(), "utf8")).toBe(before);
      expect(calls().some((l) => l.startsWith("systemctl "))).toBe(false);
    });

    it("doctor is told whether the helper is on and whether the running keeper can reach it", () => {
      expect(doctorWord()).toBe("no-systemd");
      withSystemd();
      expect(doctorWord()).toBe("off");
      expect(lares(["host-helper", "enable"]).code).toBe(0);
      expect(doctorWord()).toBe("on"); // no keeper is running, so nothing is known against it
      keeperMounts("");
      expect(doctorWord()).toBe("not-mounted");
      keeperMounts(helperDir());
      expect(doctorWord()).toBe("on");
    });

    it("a rollback works with the helper's units left behind, and touches none of them", () => {
      withSystemd();
      expect(lares(["update", "--release", RC12]).code).toBe(0);
      expect(lares(["host-helper", "enable"]).code).toBe(0);
      // The release rolled back to is from before the helper: it has none of these files.
      const old = join(root(), "releases", RC11, "services/box/ops");
      for (const name of ["host-helper-on.sh", "lares-host-helper.socket", "lares-host-helper.service"]) rmSync(join(old, name));
      writeFileSync(log, "");
      const r = lares(["rollback", "--yes"]);
      expect(r.code, r.stderr).toBe(0);
      expect(current()).toBe(`releases/${RC11}`);
      expect(systemctlCalls()).toEqual([]);
      expect(existsSync(join(prefix, "etc/systemd/system/lares-host-helper.socket"))).toBe(true);
    });
  });

  describe("previous and rollback", () => {
    const prev = () => readlinkSync(join(root(), "previous"));
    beforeEach(() => { expect(lares(["update", "--release", RC12]).code).toBe(0); writeFileSync(log, ""); });

    it("update records the release it left as previous", () => {
      expect(prev()).toBe(`releases/${RC11}`);
      expect(current()).toBe(`releases/${RC12}`);
    });

    it("a successful rollback makes the previous release current and clears previous", () => {
      const r = lares(["rollback", "--yes"]);
      expect(r.code, r.stderr).toBe(0);
      expect(current()).toBe(`releases/${RC11}`);
      expect(existsSync(join(root(), "previous"))).toBe(false);
      expect(r.stdout).toContain(`now on ${RC11}`);
    });

    it("a dry run changes nothing", () => {
      expect(lares(["rollback", "--dry-run"]).code).toBe(0);
      expect(current()).toBe(`releases/${RC12}`);
      expect(prev()).toBe(`releases/${RC11}`);
    });

    it("a failed rollback changes nothing and keeps its exit code", () => {
      const r = lares(["rollback", "--yes"], { FAIL_ROLLBACK: "1" });
      expect(r.code).toBe(3);
      expect(current()).toBe(`releases/${RC12}`);
      expect(prev()).toBe(`releases/${RC11}`);
    });

    it("with no previous release says so plainly, leaves current alone and exits 0", () => {
      rmSync(join(root(), "previous"));
      const r = lares(["rollback", "--yes"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/does not know which release/);
      expect(r.stdout).toContain("--fetch-only");
      expect(current()).toBe(`releases/${RC12}`);
    });
  });

  it("refuses an unknown command, a missing or short release name, and a user who is not root", () => {
    expect(lares(["frobnicate"]).code).toBe(64);
    expect(lares(["update"]).code).toBe(64);
    expect(lares(["update", "--release", "rc.12"]).code).toBe(64);
    expect(lares(["doctor"], { FAKE_UID: "1000" }).code).toBe(77);
  });
});
