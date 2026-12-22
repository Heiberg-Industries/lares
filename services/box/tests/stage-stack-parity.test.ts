// The compose file has two renderers: bin/render-stack.ts (install and update) and bin/render-gateway-authority-stage.ts
// (budget setup and a model change). The second one's file replaces the first one's, so anything it leaves out is lost on a
// running installation. This runs the installer's real program and compares the whole file with the stage's.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

// The reviewed policy is a root-only file on a server; these tests run as an ordinary user. Only its endpoint hash is used here.
vi.mock("../../keeper/lib/budget-native-host.js", async importOriginal => ({
  ...await importOriginal<object>(),
  readBudgetNativePolicyDocument: () => ({ endpointHash: "e".repeat(64), policies: [] }),
}));

import { stageStackOptions } from "../bin/render-gateway-authority-stage.js";
import { validateMaintenanceAdmissionIdentity } from "../bin/render-keeper-config.js";
import { main as renderStack } from "../bin/render-stack.js";
import { preparedGatewayBinding, parseInstallationSettings } from "../lib/gateway-authority.js";
import { gatewayOptionsFromSettings } from "../lib/gateway-config.js";
import { parseReleaseManifest } from "../lib/release-manifest.js";
import { PROVIDER_KEYS_IN_CONTAINER, renderStackCompose } from "../lib/stack-compose.js";

const ops = join(dirname(fileURLToPath(import.meta.url)), "..", "ops");
const network = "lares-network", subnet = "172.30.0.0/24", pgDatabase = "lares_state";
const originalTesting = process.env.LARES_MAINTENANCE_TESTING;
let prefix: string, etc: string, secrets: string, installation: string;

beforeEach(() => {
  process.env.LARES_MAINTENANCE_TESTING = "1";
  prefix = realpathSync(mkdtempSync(join(tmpdir(), "lares-parity-")));
  etc = join(prefix, "etc/lares"); secrets = join(etc, "secrets"); installation = join(prefix, "srv/lares/installation");
  execFileSync("python3", [join(ops, "maintenance-custody.py"), "prepare-fresh", prefix, subnet, "--confirm-fresh", "--test-owner"], { stdio: "pipe" });
  for (const path of [secrets, installation, join(prefix, "opt/lares")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(prefix, "release.json"), JSON.stringify({
    release: "neutral-test", migrations: { box: "001_baseline.sql" }, breaking: [],
    images: Object.fromEntries(["db", "console", "lares-gateway", "caddy"].map(name => [name, `example.invalid/${name}@sha256:${"a".repeat(64)}`])),
  }));
  writeFileSync(join(etc, "keeper.json"), JSON.stringify({
    gatewayBudget: { serviceKeyFile: join(secrets, "gateway-budget-service-key") },
    budgetNative: { directory: "/var/lib/lares/budget-native", reviewedPolicyFile: join(etc, "native-policy.json") },
  }));
});
afterEach(() => {
  rmSync(prefix, { recursive: true, force: true });
  if (originalTesting === undefined) delete process.env.LARES_MAINTENANCE_TESTING;
  else process.env.LARES_MAINTENANCE_TESTING = originalTesting;
});

function writeSettings(extra: string[]): void {
  writeFileSync(join(etc, "installation.env"), [
    "LARES_OWNER_ID=neutral-owner", "LARES_OWNER_EMAIL=owner@example.test", "LARES_DOMAIN=example.test", "LARES_MODEL_ALIAS=lares-brain",
    "LARES_MODEL=anthropic/claude-sonnet-4-5", "CONSOLE_ALLOWED_EMAILS=owner@example.test", "GATEWAY_URL=http://lares-gateway:4000", ...extra, "",
  ].join("\n"));
}
const readSettings = () => parseInstallationSettings(readFileSync(join(etc, "installation.env"), "utf8"));

/** The arguments ops/install.sh gives the program (run_stack), for this prefix. */
function installerFile(): string {
  const settings = readSettings(), out = join(prefix, "opt/lares/compose.yaml");
  const said: string[] = [];
  const code = renderStack([
    join(prefix, "release.json"), out, secrets, join(etc, "litellm-config.yaml"), join(etc, "Caddyfile"),
    `${prefix}/var/lib/lares/caddy`, `${prefix}/var/lib/lares/postgres`, network, subnet, settings.LARES_DOMAIN!,
    pgDatabase, settings.LARES_MODEL_ALIAS!, settings.LARES_MODEL!, join(etc, "gateway-start.sh"), settings.CONSOLE_ALLOWED_EMAILS!,
    `${prefix}/run/lares`, settings.LARES_OWNER_ID!, settings.OWNER_HOME_TZ ?? "", `${prefix}/srv/taste`, installation,
    `${prefix}/var/lib/lares-maintenance/postgres-auth`, prefix, `${prefix}/srv/lares/secrets/gateway-provider-keys`,
  ], line => said.push(line));
  expect(code, said.join("\n")).toBe(0);
  return readFileSync(out, "utf8");
}

function stageFile(): string {
  const settings = readSettings();
  const binding = preparedGatewayBinding(join(etc, "keeper.json"), settings.LARES_DOMAIN!)!;
  return renderStackCompose(parseReleaseManifest(readFileSync(join(prefix, "release.json"), "utf8")), stageStackOptions(
    { prefix, releaseFile: join(prefix, "release.json"), project: "lares", network, subnet, proxyAddress: "172.30.0.254", pgDatabase },
    gatewayOptionsFromSettings(settings),
    { ...binding, domain: settings.LARES_DOMAIN!, consoleAllowedEmails: settings.CONSOLE_ALLOWED_EMAILS!, ownerId: settings.LARES_OWNER_ID!,
      ownerHomeTz: settings.OWNER_HOME_TZ ?? "", modelAlias: settings.LARES_MODEL_ALIAS! },
    validateMaintenanceAdmissionIdentity(prefix, subnet)));
}

describe("the compose file budget setup and a model change put in place", () => {
  it("is the installer's own, with agents' own keys mounted read-only", () => {
    writeSettings([]);
    const installed = installerFile(), staged = stageFile();
    const volumes = (text: string) => (parse(text) as any).services["lares-gateway"].volumes;
    expect(volumes(staged)).toEqual(volumes(installed));
    expect(volumes(staged)).toContainEqual({
      type: "bind", source: `${prefix}/srv/lares/secrets/gateway-provider-keys`, target: PROVIDER_KEYS_IN_CONTAINER,
      read_only: true, bind: { create_host_path: false },
    });
    expect(staged).toBe(installed);
  });

  it("is the installer's own when every optional part is present", () => {
    writeSettings(["OWNER_HOME_TZ=Europe/Oslo", "LARES_MODEL_UTILITY=openai/synthetic-model", "LARES_MODEL_GATE=mistral/synthetic-model",
      "LARES_EMBED_MODEL=embed-model", "LARES_EMBED_BASE_URL=https://embed.example.test/v1"]);
    for (const name of ["console-vault-signing-key", "console-model-purpose-signing-key", "embed-provider-key", "openai-provider-key", "mistral-provider-key"])
      writeFileSync(join(secrets, name), "synthetic\n");
    writeFileSync(join(installation, "deadline-calendar.json"), "{}\n");
    const installed = installerFile();
    for (const name of ["console-vault-signing-key", "console-model-purpose-signing-key", "embed-provider-key", "openai-provider-key",
      "mistral-provider-key", "deadline-calendar.json"]) expect(installed, name).toContain(name);
    expect(stageFile()).toBe(installed);
  });

  it("treats an unusual optional file the way the installer does", () => {
    writeSettings([]);
    writeFileSync(join(secrets, "console-vault-signing-key"), "");
    writeFileSync(join(installation, "calendar-elsewhere.json"), "{}\n");
    symlinkSync(join(installation, "calendar-elsewhere.json"), join(installation, "deadline-calendar.json"));
    const installed = installerFile();
    expect(installed).not.toContain("console-vault-signing-key");
    expect(installed).toContain("deadline-calendar.json");
    expect(stageFile()).toBe(installed);
    // An unusable signing key is refused by both, never dropped silently.
    symlinkSync(join(secrets, "elsewhere"), join(secrets, "console-model-purpose-signing-key"));
    expect(installerFile).toThrow(/not a non-empty regular file/);
    expect(stageFile).toThrow(/not a non-empty regular file/);
  });

  it("names the same folder in the installer, the check before a change and the renderer", () => {
    expect(readFileSync(join(ops, "install.sh"), "utf8")).toContain('local provider_keys_dir="$PREFIX/srv/lares/secrets/gateway-provider-keys"');
    expect(readFileSync(join(ops, "budget-commands.py"), "utf8")).toContain('AGENT_KEYS_DIRECTORY = "/srv/lares/secrets/gateway-provider-keys"');
  });
});
