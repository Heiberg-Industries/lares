import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { denylistPatterns } from "./helpers/denylist.js";
import { assertDatabaseAuthDirectory, renderDatabaseBootstrapCompose, renderStackCompose } from "../lib/stack-compose.js";
import { optionalRegularFile } from "../bin/render-stack.js";
import { renderNativePolicy } from "../bin/render-native-policy.js";
import { extraVendors, gatewayAdmissionProfile, gatewayOptionsFromSettings, renderGatewayConfig } from "../lib/gateway-config.js";
import type { ReleaseManifest } from "../lib/release-manifest.js";

const D = (n: string) => `example.invalid/lares-${n}@sha256:${"a".repeat(64)}`;

const MANIFEST: ReleaseManifest = {
  release: "2026-10-01",
  images: { db: D("db"), console: D("console"), "lares-gateway": D("gateway"), caddy: D("caddy") },
  migrations: { box: "001_baseline.sql" },
  breaking: [],
};

const OPTS = {
  secretsDir: "/etc/lares/secrets",
  socketDir: "/run/lares",
  tasteDir: "/srv/taste",
  gatewayConfigFile: "/etc/lares/litellm-config.yaml",
  gatewayStartScript: "/etc/lares/gateway-start.sh",
  caddyfile: "/etc/lares/Caddyfile",
  caddyDataDir: "/var/lib/lares/caddy",
  dbDataDir: "/var/lib/lares/postgres",
  databaseAuthDir: "/var/lib/lares-maintenance/postgres-auth",
  maintenanceAdmission: { directory: "/var/lib/lares-maintenance/admission", installationId: "123e4567-e89b-42d3-a456-426614174000", epoch: 7 },
  network: "lares-network",
  subnet: "172.30.0.0/24",
  domain: "example.invalid",
  consoleAllowedEmails: "owner@example.invalid",
  ownerId: "fixture-owner",
  ownerHomeTz: "Europe/Berlin",
  modelAlias: "lares-brain",
  pgDatabase: "lares_state",
  deadlineCalendarFile: null,
};

describe("the generated stack compose file", () => {
  it("requires the exact validated external auth path", () => {
    expect(() => assertDatabaseAuthDirectory(
      "/srv/lares/jump/../var/lib/lares-maintenance/postgres-auth",
      "/srv/lares", "172.30.0.0/24",
    )).toThrow(/must name this installation's protected custody/);
    expect(() => assertDatabaseAuthDirectory(
      "/srv/lares/var/lib/lares-maintenance/postgres-auth/",
      "/srv/lares", "172.30.0.0/24",
    )).toThrow(/must name this installation's protected custody/);
  });

  it("validates prepared external auth and refuses missing, partial, blocked, or redirected custody", async () => {
    const { chmodSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { execFileSync } = await import("node:child_process");
    const temporaryRoot = process.platform === "darwin" ? "/private/tmp" : tmpdir();
    const prefix = mkdtempSync(join(temporaryRoot, "lares-database-auth-validation-"));
    const authDir = join(prefix, "var", "lib", "lares-maintenance", "postgres-auth");
    const ops = join(dirname(fileURLToPath(import.meta.url)), "..", "ops");
    const envBefore = process.env.LARES_MAINTENANCE_TESTING;
    process.env.LARES_MAINTENANCE_TESTING = "1";
    try {
      const prepareArgs = [join(ops, "maintenance-custody.py"), "prepare-fresh", prefix, "172.30.0.0/24", "--confirm-fresh"];
      if (process.getuid?.() !== 0) prepareArgs.push("--test-owner");
      execFileSync("python3", prepareArgs, { stdio: "pipe" });
      expect(() => assertDatabaseAuthDirectory(authDir, prefix, "172.30.0.0/24")).not.toThrow();

      const refused = () => expect(() => assertDatabaseAuthDirectory(authDir, prefix, "172.30.0.0/24")).toThrow();
      const moved = `${authDir}.moved`;
      renameSync(authDir, moved);
      refused();
      renameSync(moved, authDir);

      const custodyDir = join(prefix, "var", "lib", "lares-maintenance", "custody");
      const pending = join(custodyDir, "preparation.pending");
      writeFileSync(pending, "incomplete\n", { mode: 0o600 });
      refused();
      rmSync(pending);

      const intent = join(prefix, "var", "lib", "lares-maintenance", "admission", "intent.json");
      const intentBytes = readFileSync(intent);
      const intentInode = statSync(intent).ino;
      const record = { ...JSON.parse(intentBytes.toString("utf8")), state: "blocked" };
      chmodSync(intent, 0o600);
      writeFileSync(intent, `${JSON.stringify(record, Object.keys(record).sort())}\n`);
      chmodSync(intent, 0o444);
      refused();
      chmodSync(intent, 0o600);
      writeFileSync(intent, intentBytes);
      chmodSync(intent, 0o444);
      expect(statSync(intent).ino).toBe(intentInode);

      const redirected = join(prefix, "redirected-auth-target");
      renameSync(authDir, redirected);
      symlinkSync(redirected, authDir);
      expect(lstatSync(authDir).isSymbolicLink()).toBe(true);
      refused();
      unlinkSync(authDir);
      renameSync(redirected, authDir);
      expect(() => assertDatabaseAuthDirectory(authDir, prefix, "172.30.0.0/24")).not.toThrow();
    } finally {
      if (envBefore === undefined) delete process.env.LARES_MAINTENANCE_TESTING;
      else process.env.LARES_MAINTENANCE_TESTING = envBefore;
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it("mounts only an existing regular Vault key file, never a symlink or directory", async () => {
    const { mkdtemp, mkdir, rm, symlink, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "lares-vault-render-"));
    try {
      const missing = join(root, "missing");
      expect(optionalRegularFile(missing)).toBeNull();
      const key = join(root, "key"); await writeFile(key, "fixture");
      expect(optionalRegularFile(key)).toBe(key);
      const folder = join(root, "folder"); await mkdir(folder);
      expect(optionalRegularFile(folder)).toBeNull();
      const link = join(root, "link"); await symlink(key, link);
      expect(optionalRegularFile(link)).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("gives the console the deadline calendar read-only, with the setting naming it, only when the file exists", () => {
    const host = "/srv/lares/installation/deadline-calendar.json";
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, deadlineCalendarFile: host })) as any;
    expect(doc.services.console.volumes).toContain(`${host}:/srv/lares/installation/deadline-calendar.json:ro`);
    expect(doc.services.console.environment.DEADLINE_CALENDAR_FILE).toBe("/srv/lares/installation/deadline-calendar.json");
    const none = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(none.services.console.volumes.some((v: unknown) =>
      (typeof v === "string" ? v : JSON.stringify(v) ?? "").includes("deadline-calendar"),
    )).toBe(false);
  });

  it("names every service by digest, and nothing else", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.services.db.image).toBe(D("db"));
    expect(doc.services.db.command).toEqual(["postgres", "-c", "hba_file=/run/lares-auth/pg_hba.conf"]);
    expect(doc.services.db.volumes).toContainEqual({ type: "bind", source: OPTS.databaseAuthDir, target: "/run/lares-auth", read_only: true, bind: { create_host_path: false } });
    expect(doc.services.console.image).toBe(D("console"));
    expect(doc.services["lares-gateway"].image).toBe(D("gateway"));
    expect(doc.services.caddy.image).toBe(D("caddy"));
  });

  it("starts Console only through the receipt-bound guard and exact readonly admission bind", () => {
    const console = (parse(renderStackCompose(MANIFEST, OPTS)) as any).services.console;
    expect(console.entrypoint).toEqual([
      "/usr/local/lib/lares/maintenance-admission-v1", "/run/lares-maintenance/admission",
      OPTS.maintenanceAdmission.installationId, "7", "--",
    ]);
    expect(console.command).toEqual(["/usr/local/bin/lares-console-start"]);
    expect(console.volumes).toContainEqual({
      type: "bind", source: OPTS.maintenanceAdmission.directory,
      target: "/run/lares-maintenance/admission", read_only: true, bind: { create_host_path: false },
    });
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, maintenanceAdmission: { ...OPTS.maintenanceAdmission, directory: "/var/lib/lares/../admission" } })).toThrow(/admission identity/);
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, maintenanceAdmission: { ...OPTS.maintenanceAdmission, installationId: "not-a-uuid" } })).toThrow(/admission identity/);
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, maintenanceAdmission: { ...OPTS.maintenanceAdmission, epoch: 0 } })).toThrow(/admission identity/);
  });

  it("starts the gateway only through the fixed Python guard and exact readonly custody binds", () => {
    const gateway = (parse(renderStackCompose(MANIFEST, OPTS)) as any).services["lares-gateway"];
    expect(gateway.entrypoint).toEqual([
      "python", "-I", "/opt/lares-gateway/gateway_admission.py", "guard",
      "/run/lares-maintenance/admission", OPTS.maintenanceAdmission.installationId, "7", "--",
    ]);
    expect(gateway.command).toEqual(["/usr/local/bin/lares-gateway-start"]);
    expect(gateway.volumes).toContainEqual({
      type: "bind", source: `${OPTS.gatewayStartScript}.gateway_admission.py`,
      target: "/opt/lares-gateway/gateway_admission.py", read_only: true, bind: { create_host_path: false },
    });
    expect(gateway.volumes).toContainEqual({
      type: "bind", source: OPTS.maintenanceAdmission.directory,
      target: "/run/lares-maintenance/admission", read_only: true, bind: { create_host_path: false },
    });
  });

  it("refuses when the manifest names no image for a service this file needs", () => {
    const { console: _drop, ...images } = MANIFEST.images;
    expect(() => renderStackCompose({ ...MANIFEST, images }, OPTS)).toThrow(/console/);
  });

  it("publishes the database port to loopback only, matching run_database's own PGHOST default", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.services.db.ports).toEqual(["127.0.0.1:5432:5432"]);
    expect(doc.services["lares-gateway"].ports).toEqual(["127.0.0.1:4000:4000"]);
  });

  it("publishes nothing else — only caddy opens a port beyond loopback (this engine never touches a firewall, so a port it does not publish here can never be reached from outside)", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    for (const [name, svc] of Object.entries(doc.services) as [string, any][]) {
      if (name === "db" || name === "lares-gateway") continue;
      if (name === "caddy") { expect(svc.ports).toEqual(["80:80", "443:443"]); continue; }
      expect(svc.ports ?? []).toEqual([]);
    }
  });

  it("keeps operator credentials out of the normal database service", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.secrets["database-password"].file).toBe("/etc/lares/secrets/database-password");
    expect(doc.services.db.environment).toBeUndefined();
    expect(doc.services.db.secrets).toBeUndefined();
  });

  it("gives the console every secret it actually reads, or it cannot reach the database or an account", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    const env = doc.services.console.environment;
    // services/console/lib/db.ts reads PGPASSWORD_FILE, never DATABASE_URL.
    expect(env.PGPASSWORD_FILE).toBe("/run/secrets/database-password");
    expect(env.PGHOST).toBe("db");
    expect(env.PGDATABASE).toBe(OPTS.pgDatabase);
    expect(env.PGUSER).toBe("lares_app");
    expect(env.LARES_CONFIGURED_MODEL_ALIAS).toBe(OPTS.modelAlias);
    expect(env.CONSOLE_ALLOWED_EMAILS).toBe(OPTS.consoleAllowedEmails);
    expect(env.AGENT_OWNER_USER_ID).toBe(OPTS.ownerId);
    expect(env.OWNER_HOME_TZ).toBe(OPTS.ownerHomeTz);
    expect(env.CONSOLE_OAUTH_REDIRECT).toBe("https://example.invalid/api/auth/callback");
    expect(env.LARES_PUBLIC_DOOR_ORIGIN).toBe("https://example.invalid");
    expect(doc.services.console.env_file).toEqual([
      { path: "/etc/lares/console-oauth.env", required: false },
    ]);
    expect(doc.services.console.volumes).toContain("/run/lares:/run/lares");
    expect(doc.services.console.volumes).toContain("/srv/taste:/srv/taste");
    expect(env.DEADLINE_CALENDAR_FILE).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    // services/console/lib/accounts.ts throws without it when an account is connected.
    expect(env.TOKEN_ENC_KEY_FILE).toBe("/run/secrets/token-enc-key");
    expect(env.CONSOLE_VAULT_SIGNING_KEY_FILE).toBeUndefined();
    expect(env.CONSOLE_MODEL_PURPOSE_SIGNING_KEY_FILE).toBeUndefined();
    for (const name of [
      "database-password",
      "token-enc-key",
      "console-session-secret",
      "eve-route-password",
    ]) {
      expect(doc.services.console.secrets).toContain(name);
      expect(doc.secrets[name].file).toBe(`${OPTS.secretsDir}/${name}`);
    }
    expect(doc.services.console.secrets).not.toContain("console-vault-signing-key");
    expect(doc.secrets["console-vault-signing-key"]).toBeUndefined();
  });

  it("mounts the Vault signing key only when render-stack supplies its exact regular-file custody path", () => {
    const keyFile = `${OPTS.secretsDir}/console-vault-signing-key`;
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, consoleVaultSigningKeyFile: keyFile })) as any;
    expect(doc.services.console.environment.CONSOLE_VAULT_SIGNING_KEY_FILE).toBe("/run/secrets/console-vault-signing-key");
    expect(doc.services.console.secrets).toContain("console-vault-signing-key");
    expect(doc.secrets["console-vault-signing-key"].file).toBe(keyFile);
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, consoleVaultSigningKeyFile: "relative/key" })).toThrow("absolute");
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, consoleVaultSigningKeyFile: `${OPTS.secretsDir}/other` })).toThrow("custody file");
  });

  it("mounts a dedicated model-purpose signer only when its exact custody path is supplied", () => {
    const keyFile = `${OPTS.secretsDir}/console-model-purpose-signing-key`;
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, consoleModelPurposeSigningKeyFile: keyFile })) as any;
    expect(doc.services.console.environment.CONSOLE_MODEL_PURPOSE_SIGNING_KEY_FILE).toBe("/run/secrets/console-model-purpose-signing-key");
    expect(doc.services.console.secrets).toContain("console-model-purpose-signing-key");
    expect(doc.secrets["console-model-purpose-signing-key"].file).toBe(keyFile);
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, consoleModelPurposeSigningKeyFile: "relative/key" })).toThrow("absolute");
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, consoleModelPurposeSigningKeyFile: `${OPTS.secretsDir}/other` })).toThrow("custody file");
  });

  it("gives only the gateway the exact read-only staged admission key and authority references", () => {
    const keyFile = `${OPTS.secretsDir}/gateway-budget-service-key`;
    const authority = { origin: "https://example.invalid", endpointHash: "b".repeat(64), serviceKeyFile: keyFile };
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, gatewayAuthority: authority })) as any;
    const gateway = doc.services["lares-gateway"];
    expect(gateway.environment).toMatchObject({
      LARES_GATEWAY_ADMISSION_URL: authority.origin,
      LARES_GATEWAY_ENDPOINT_HASH: authority.endpointHash,
      LARES_GATEWAY_SERVICE_KEY_FILE: "/run/secrets/gateway-budget-service-key",
    });
    expect(gateway.volumes).toContainEqual({
      type: "bind", source: keyFile, target: "/run/secrets/gateway-budget-service-key",
      read_only: true, bind: { create_host_path: false },
    });
    expect(doc.services.console.environment).not.toHaveProperty("LARES_GATEWAY_SERVICE_KEY_FILE");
    expect(doc.services.console.volumes).not.toContain(keyFile);
    expect(() => renderStackCompose(MANIFEST, { ...OPTS, gatewayAuthority: { ...authority, serviceKeyFile: `${OPTS.secretsDir}/elsewhere` } })).toThrow("authority");
  });

  it("mounts the agents' provider key directory read-only into the gateway and nowhere else", () => {
    const keys = "/srv/lares/secrets/gateway-provider-keys";
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, providerKeysDir: keys })) as any;
    const mount = { type: "bind", source: keys, target: "/run/lares/provider-keys", read_only: true, bind: { create_host_path: false } };
    expect(doc.services["lares-gateway"].volumes).toContainEqual(mount);
    for (const [name, service] of Object.entries<any>(doc.services)) {
      if (name === "lares-gateway") continue;
      expect(JSON.stringify(service)).not.toContain("provider-keys");
    }
    // Absent, the file is byte-identical to what it was before there was such a directory.
    expect(renderStackCompose(MANIFEST, { ...OPTS })).not.toContain("provider-keys");
    for (const bad of ["relative/keys", "/srv/lares/secrets/../x", "/srv/lares/keys/", "/srv/lares\nkeys"])
      expect(() => renderStackCompose(MANIFEST, { ...OPTS, providerKeysDir: bad })).toThrow(/Provider key directory/);
  });

  it("turns the gateway's local cost map on, so it loads costs without a network fetch at start", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.services["lares-gateway"].environment.LITELLM_LOCAL_MODEL_COST_MAP).toBe("True");
  });

  it("brings every service back after a reboot — a stack that does not restart is not a stack", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    for (const svc of Object.values(doc.services) as any[]) {
      expect(svc.restart).toBe("unless-stopped");
    }
  });

  it("names no installation anywhere in the rendered text", () => {
    const text = renderStackCompose(MANIFEST, OPTS);
    expect(text.toLowerCase()).not.toContain("lares-agent");
    for (const re of denylistPatterns()) expect(re.test(text)).toBe(false);
  });

  it("defines the network itself — it is not external, unlike compose.lares-keeper.yaml's", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.networks[OPTS.network].external).toBeUndefined();
    expect(doc.networks[OPTS.network].ipam.config[0].subnet).toBe(OPTS.subnet);
  });

  // Compose names a network it creates "<project>_<key>" unless the definition carries its own
  // `name:`. compose.lares-keeper.yaml joins this same network with `external: true` +
  // `name: ${LARES_NETWORK:?existing network}`, and services/keeper/lib/docker.ts's inventory
  // runs a LITERAL `docker network inspect <network>` — so a project prefix here is three
  // places disagreeing about one name, and the keeper throws "Network unavailable".
  it("names the network itself, so compose does not project-prefix what the keeper looks up literally", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.networks[OPTS.network].name).toBe(OPTS.network);
  });

  // services/box/ops/Caddyfile opens with `{$LARES_DOMAIN}` — Caddy's OWN substitution, read
  // from the Caddy process's environment inside the container. Unset, it substitutes to empty,
  // the site block has no address, and Caddy does not start.
  it("gives Caddy the domain in its own environment, or its site block has no address", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.services.caddy.environment.LARES_DOMAIN).toBe(OPTS.domain);
  });

  // images/gateway-runtime/start.sh refuses outright — `: "${MODEL_PROVIDER_KEY_FILE:?...}"`,
  // then the same for GATEWAY_MASTER_KEY_FILE — unless both names are set. Both point at the
  // mounted secret paths, which mirror the on-disk names exactly.
  // bin/render-stack.ts writes this file ; this file only mounts it, read-only, where
  // the gateway's own start script points LiteLLM (gateway-start-script.test.ts).
  it("mounts the generated gateway config where the gateway container reads it", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    expect(doc.services["lares-gateway"].volumes)
      .toContain(`${OPTS.gatewayConfigFile}:/etc/litellm/config.yaml:ro`);
  });

  // The guard replaces upstream's default CMD with the one fixed script it admits.
  it("makes the fixed guard admit only the mounted engine start script", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    const gateway = doc.services["lares-gateway"];
    const mount = (gateway.volumes as unknown[]).find((v) => typeof v === "string" && v.startsWith(`${OPTS.gatewayStartScript}:`));
    expect(mount, "the gateway's start script is not mounted into the container at all").toBeTruthy();
    const [, target, mode] = String(mount).split(":");
    expect(gateway.entrypoint).toEqual([
      "python", "-I", "/opt/lares-gateway/gateway_admission.py", "guard",
      "/run/lares-maintenance/admission", OPTS.maintenanceAdmission.installationId, "7", "--",
    ]);
    expect(gateway.command).toEqual([target]);
    expect(mode, "the start script is mounted writable").toBe("ro");
  });

  it("gives the gateway file-only credentials and its own database coordinates", () => {
    const doc = parse(renderStackCompose(MANIFEST, OPTS)) as any;
    const env = doc.services["lares-gateway"].environment;
    expect(env.MODEL_PROVIDER_KEY_FILE).toBe("/run/secrets/model-provider-key");
    expect(env.GATEWAY_MASTER_KEY_FILE).toBe("/run/secrets/gateway-master-key");
    expect(env.DATABASE_PASSWORD_FILE).toBe("/run/secrets/gateway-database-password");
    expect(env.PGHOST).toBe("db");
    expect(env.PGPORT).toBe("5432");
    expect(env.PGDATABASE).toBe("litellm");
    expect(env.PGUSER).toBe("lares_gateway");
    expect(env.DATABASE_URL).toBeUndefined();
    expect(doc.services["lares-gateway"].secrets).toEqual(
      expect.arrayContaining(["model-provider-key", "gateway-master-key", "gateway-database-password"]),
    );
    expect(doc.services["lares-gateway"].depends_on).toContain("db");
  });

  it("hands the gateway an embedding key only when the embedding model is on, and is otherwise byte-identical", () => {
    const plain = renderStackCompose(MANIFEST, OPTS);
    expect(renderStackCompose(MANIFEST, { ...OPTS, embeddingKey: false })).toBe(plain);
    expect(plain).not.toContain("embed-provider-key");
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, embeddingKey: true })) as any;
    const gateway = doc.services["lares-gateway"];
    expect(gateway.environment.EMBED_PROVIDER_KEY_FILE).toBe("/run/secrets/embed-provider-key");
    expect(gateway.secrets).toContain("embed-provider-key");
    expect(doc.secrets["embed-provider-key"]).toEqual({ file: `${OPTS.secretsDir}/embed-provider-key` });
    // No other service sees it.
    for (const [name, service] of Object.entries<any>(doc.services))
      if (name !== "lares-gateway") expect(JSON.stringify(service)).not.toContain("embed-provider-key");
  });

  it.each([
    ["openai", "gpt-5-mini", "https://api.openai.com/v1"], ["mistral", "mistral-small-latest", "https://api.mistral.ai/v1"],
  ])("names %s in the config, profile, spending policy and key mount after a move, and is byte-identical after the move back", (vendor, model, base) => {
    const rendered = (utility?: string) => {
      const options = gatewayOptionsFromSettings({ LARES_MODEL_ALIAS: "lares-brain", LARES_MODEL: "anthropic/claude-opus-5", LARES_MODEL_UTILITY: utility });
      return {
        config: renderGatewayConfig(options), profile: JSON.stringify(gatewayAdmissionProfile(options)),
        stack: renderStackCompose(MANIFEST, { ...OPTS, extraVendorKeys: extraVendors(options) }),
        policy: renderNativePolicy({
          alias: "lares-brain", providerModel: "anthropic/claude-opus-5", gatewayUrl: "http://lares-gateway:4000", installationLimit: "100", personLimit: "15",
          prices: { input: "5", output: "25", cacheRead: "0.5", cacheWrite: "6.25" },
          ...(options.purposeModels ? { purposeModels: options.purposeModels, aliasPrices: { "lares-utility": { input: "1", output: "2", cacheRead: "0", cacheWrite: "0" } } } : {}),
        }),
      };
    };
    const before = rendered(), moved = rendered(`${vendor}/${model}`);
    const served = (parse(moved.config) as any).model_list.find((entry: any) => entry.model_name === "lares-utility").litellm_params;
    expect(served).toMatchObject({ model: `openai/${model}`, api_base: base, api_key: `os.environ/LARES_${vendor.toUpperCase()}_PROVIDER_KEY` });
    expect(JSON.parse(moved.profile).routes).toEqual({ "lares-utility": { provider: vendor, model, providerBaseUrl: base } });
    // The policy is reviewed against the very profile the gateway runs.
    for (const entry of moved.policy.policy.policies) expect(entry.capability).toEqual(JSON.parse(moved.profile));
    expect(moved.policy.pricedAliases.find(entry => entry.alias === "lares-utility")!.model).toBe(`${vendor}/${model}`);
    const gateway = (parse(moved.stack) as any).services["lares-gateway"];
    expect(gateway.secrets).toContain(`${vendor}-provider-key`);
    expect(gateway.environment[`${vendor.toUpperCase()}_PROVIDER_KEY_FILE`]).toBe(`/run/secrets/${vendor}-provider-key`);
    // The change writes the main model's name for a job moved back, which is the same as naming none.
    expect(rendered("anthropic/claude-opus-5")).toEqual(before);
  });

  it("hands the gateway a key file per extra vendor only when a job uses one, and is otherwise byte-identical", () => {
    const plain = renderStackCompose(MANIFEST, OPTS);
    expect(renderStackCompose(MANIFEST, { ...OPTS, extraVendorKeys: [] })).toBe(plain);
    const doc = parse(renderStackCompose(MANIFEST, { ...OPTS, extraVendorKeys: ["openai", "mistral"] })) as any;
    const gateway = doc.services["lares-gateway"];
    expect(gateway.environment.OPENAI_PROVIDER_KEY_FILE).toBe("/run/secrets/openai-provider-key");
    expect(gateway.environment.MISTRAL_PROVIDER_KEY_FILE).toBe("/run/secrets/mistral-provider-key");
    expect(gateway.secrets).toEqual(expect.arrayContaining(["openai-provider-key", "mistral-provider-key"]));
    expect(doc.secrets["mistral-provider-key"]).toEqual({ file: `${OPTS.secretsDir}/mistral-provider-key` });
    for (const [name, service] of Object.entries<any>(doc.services))
      if (name !== "lares-gateway") expect(JSON.stringify(service)).not.toContain("provider-key");
  });

  it("renders a database-only bootstrap with the host-only operator file and no application services", () => {
    const doc = parse(renderDatabaseBootstrapCompose(MANIFEST, {
      operatorPasswordFile: "/etc/lares/operator/database-password",
      dbDataDir: OPTS.dbDataDir,
      databaseAuthDir: OPTS.databaseAuthDir,
      network: OPTS.network,
      subnet: OPTS.subnet,
    })) as any;
    expect(Object.keys(doc.services)).toEqual(["db"]);
    expect(doc.services.db.environment.POSTGRES_USER).toBe("lares_operator");
    expect(doc.services.db.environment.POSTGRES_PASSWORD_FILE).toBe("/run/secrets/operator-password");
    expect(doc.secrets["operator-password"].file).toBe("/etc/lares/operator/database-password");
    expect(doc.services.db.command).toEqual(["postgres", "-c", "hba_file=/run/lares-auth/pg_hba.conf"]);
    expect(doc.services.db.volumes).toContainEqual({ type: "bind", source: OPTS.databaseAuthDir, target: "/run/lares-auth", read_only: true, bind: { create_host_path: false } });
  });
});
