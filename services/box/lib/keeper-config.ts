/**
 * The file the keeper boots from (`/etc/lares/keeper.json`), rendered from the release file the
 * installer was given. Nothing here pulls an image, talks to a registry, reads a file or
 * touches a container — data in, one object out, exactly like `stack-compose.ts` beside it.
 *
 * IT RETURNS A WHOLE `KeeperConfig`, NOT A `LifecycleConfig`. `services/keeper/lib/config.ts`'s
 * `loadKeeperConfig` parses that path with a `.strict()` schema in which `lifecycle` is one
 * OPTIONAL nested field among twelve; a bare lifecycle block written there is refused with
 * "keeper: invalid configuration in <path>: <field>: <reason>" and the keeper does not start. The type below
 * is that schema's own, imported by type only — nothing of the keeper's runtime (zod, pg) is
 * loaded into the installer by this file.
 *
 * THE FIRST AGENT IS THE OWNER'S, WHATEVER IT IS NAMED. The console asks the owner for a name
 * and one of three roles after installation, so the keeper cannot key the fresh binding by a
 * guessed literal name. Role defaults carry the real owner id and the shared route-password
 * source; an exact per-name binding, when an existing installation has one, still wins.
 */
import { isAbsolute, join, normalize } from "node:path";
import { imageFor, type ReleaseManifest } from "./release-manifest.js";
import type { KeeperConfig } from "../../keeper/lib/config.js";
import { ENGINE_DATABASE_ROLES } from "./database-privileges.js";
import { DEADLINE_CALENDAR_IN_CONTAINER } from "./stack-compose.js";

/** The agents' own compose file, the one the keeper WRITES. Its name is fixed here because two
 *  fields of the keeper's configuration are two readings of the same file and must agree:
 *  `files` (relative, resolved against `dir` — `docker.ts`'s `execute`) and
 *  `lifecycle.composeFile` (absolute — `ownedDocker`'s `-f`). */
export const AGENTS_COMPOSE_FILE = "compose.lares-agents.yaml";
/** The keeper-rendered compose file for managed services that are not agents (the Notion sync). */
export const SERVICES_COMPOSE_FILE = "compose.lares-services.yaml";

/** The one route consumer outside custody uses: the keeper's own address on the fleet network,
 *  which is where its calls to outside tools leave from. Its host list starts empty and is
 *  extended by the keeper from saved, owner-consented outside tools (never written here). */
export const OUTSIDE_ROUTE_CONSUMER_NAME = "outside-route";

function ipv4ToInt(address: string): number {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some(p => !/^(0|[1-9][0-9]{0,2})$/.test(p) || Number(p) > 255))
    throw new Error(`"${address}" is not an IPv4 address`);
  return parts.reduce((total, p) => total * 256 + Number(p), 0);
}
function intToIpv4(value: number): string {
  return [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join(".");
}

/** The keeper's own reserved address: the one just below the proxy's, inside the fleet subnet.
 *  The proxy takes the top of the range and Docker hands ordinary services out from the bottom,
 *  so the pair never meets. It is refused, in words that say what to change, when that address
 *  would be the network address, Docker's gateway (the first usable address, network+1), the
 *  broadcast address, the proxy itself or any address already reserved. */
export function deriveKeeperAddress(proxyAddress: string, subnet: string, reserved: readonly string[] = []): string {
  const [base, bits] = subnet.split("/");
  const prefix = Number(bits);
  if (!base || !Number.isInteger(prefix) || prefix < 8 || prefix > 29) throw new Error(`The fleet subnet "${subnet}" is not usable for a keeper address`);
  const size = 2 ** (32 - prefix);
  const network = Math.floor(ipv4ToInt(base) / size) * size;
  const proxy = ipv4ToInt(proxyAddress);
  const candidate = proxy - 1;
  const advice = "Put the proxy higher in the fleet subnet (its default is the second-to-last address) and run the installer again.";
  if (proxy < network || proxy >= network + size - 1)
    throw new Error(`The proxy address ${proxyAddress} is not inside the fleet subnet ${subnet}, or is its last address. ${advice}`);
  if (candidate <= network + 1)
    throw new Error(`There is no free address below the proxy's for the keeper: it would be ${intToIpv4(candidate)}, the network or Docker gateway address. ${advice}`);
  const address = intToIpv4(candidate);
  if (address === proxyAddress || reserved.includes(address))
    throw new Error(`The address just below the proxy (${address}) is already reserved. ${advice}`);
  return address;
}

/** The address the keeper container is pinned to: the outside route's source when custody is
 *  on (the route and the container must be the same address), otherwise the derived one. */
export function keeperAddressFor(config: KeeperConfig, proxyAddress: string): string {
  const selected = config.outsideCustody?.routeConsumerName;
  const consumer = selected ? config.lifecycle?.egress.legacyConsumers.find(c => c.name === selected) : undefined;
  return consumer?.address ?? deriveKeeperAddress(proxyAddress, config.lifecycle!.subnet);
}

/** Where the roles and their templates live INSIDE the keeper image, not on the host: the
 *  keeper reads `join(templatesDir, role, "role.md")` and `deployedToolsFor(join(rolesDir,
 *  role))` from its own filesystem (the keeper lifecycle installation research
 *  fixes both paths). They are not an installation's choice, so they are not options. */
export const KEEPER_ROLES_DIR = "/app/services";
export const KEEPER_TEMPLATES_DIR = "/app/packages/agent-kit/templates";

/** The egress proxy's compose service name, and the address agents reach it on. Both are the
 *  keeper's own (`compose.lares-keeper.yaml`'s `container_name`), not this installation's. */
export const PROXY_CONTAINER = "lares-egress-proxy";
const PROXY_URL = `http://${PROXY_CONTAINER}:8888`;

/** The database service name inside the fleet's own network. The loopback port the stack
 *  publishes (127.0.0.1:5432) exists for the host's migration run; nothing in a container uses
 *  it. */
const DB_HOST = "db";
const DB_PORT = 5432;
const APP_DATABASE_ROLE = ENGINE_DATABASE_ROLES.application;
const FINANCIAL_DATABASE_ROLE = ENGINE_DATABASE_ROLES.financial;
const WORKFLOW_PROVISIONER_ROLE = "lares_workflow_provisioner";
const WORKFLOW_OWNER_ROLE = "lares_workflow_owner";
const WORKFLOW_RUNTIME_ROLE = "lares_workflow";

export interface KeeperConfigOptions {
  /** Compose project name for the agents the keeper owns (`docker compose --project-name`). */
  readonly project: string;
  /** Must be the network F1's `renderStackCompose` created — `docker.ts`'s inventory runs a
   *  literal `docker network inspect` on this string. */
  readonly network: string;
  readonly subnet: string;
  /** Completed, root-validated host receipt identity required by each generated role runtime. */
  readonly maintenanceAdmission: { readonly hostDirectory: string; readonly installationId: string; readonly epoch: number };
  readonly proxyAddress: string;
  /** The keeper-owned root, mounted into the keeper container at the SAME absolute path
   *  (`compose.lares-keeper.yaml`'s `${LARES_ROOT}:${LARES_ROOT}`). It is also the compose
   *  project directory, and the agents' compose file is written inside it. */
  readonly dir: string;
  /** `/srv/lares/agents` — one folder per agent (ADR-0015). The keeper mounts
   *  `${agentsDir}/${name}:/definition:ro` itself. */
  readonly agentsDir: string;
  readonly retiredDir: string;
  readonly backupDir: string;
  readonly egressDir: string;
  /** `$PREFIX/etc/lares/secrets` — where `install.sh` generated this installation's secrets. */
  readonly secretsDir: string;
  readonly pgDatabase: string;
  /** GATEWAY_URL, e.g. the gateway's compose service name on the fleet's own network. */
  readonly gatewayUrl: string;
  /** The id `run_first_owner` just wrote into the identity register. */
  readonly ownerId: string;
  /** Console login identity, separate from the register id. Missing means no app authority. */
  readonly credentialAdministrator?: string;
  /** Host path of the installation's deadline calendar, set ONLY when it is a regular file. The
   *  chief of staff's default binding then mounts it read-only at the same in-container path
   *  the console uses and names it in DEADLINE_CALENDAR_FILE. The creative agent never gets it. */
  readonly deadlineCalendarFile?: string;
  /** `https://<domain>` — where outside services reach this installation's doors. Webhook
   *  registration and Slack app creation refuse to run without it. */
  readonly publicDoorOrigin: string;
  /** The owner's IANA time zone (`OWNER_HOME_TZ` in installation.env). Handed to every agent,
   *  because the keeper never sees the installer's environment. Blank = leave agents on UTC. */
  readonly ownerHomeTz?: string;
  /** The schedules master switch of an earlier keeper.json, kept across installer runs. */
  readonly previousSchedulesLive?: boolean;
  readonly previousBudgetFinancial?: KeeperConfig["budgetFinancial"];
  readonly previousBudgetNative?: KeeperConfig["budgetNative"];
  readonly previousOutsideCustody?: KeeperConfig["outsideCustody"];
  readonly previousOutsideRouteConsumer?: NonNullable<KeeperConfig['lifecycle']>['egress']['legacyConsumers'][number];
  /** SHA-256 (hex) of the outside custody key the installer has just prepared on a host that had
   *  none. Ignored when an earlier keeper.json already holds outside custody. */
  readonly newOutsideKeyFingerprint?: string;
  readonly previousGatewayBudget?: KeeperConfig["gatewayBudget"];
  /** What the keeper.json already on this host said about the Notion key slot, or nothing on a
   *  fresh install. Decides whether the slot is rendered prepared (see `decideNotionSlot`). */
  readonly previousNotionSlot?: PreviousNotionSlot;
  /** Optional Console model-purpose signer. Omit only when the installation has no custody file. */
  readonly modelPurposeConsoleSigningKeyFile?: string | null;
  /** Dedicated shared socket subdirectory for the chief-only model-purpose claim socket. */
  readonly modelPurposeRuntimeDir?: string | null;
}

/** The parts of an earlier keeper.json that say who could already be using a Notion key. */
export interface PreviousNotionSlot {
  /** The `mode` the file was rendered in. Anything but "rendered" is an older per-agent-image install. */
  readonly mode?: unknown;
  readonly credentials?: { prepared?: unknown; inventoryComplete?: unknown; retainedConsumers?: unknown };
  /** Hosts the egress proxy lets outside services reach (`lifecycle.egress.legacyConsumers`). */
  readonly legacyConsumerHosts: readonly (readonly string[])[];
  /** Every binding's secret keys (`lifecycle.bindings` and `lifecycle.defaultBindings`). */
  readonly bindingSecretKeys: readonly string[];
}

export interface NotionSlotDecision {
  readonly prepared: boolean;
  readonly inventoryComplete: boolean;
  readonly retainedConsumers: NonNullable<KeeperConfig["credentials"]>["retainedConsumers"];
  /** Set when the slot stays unprepared on purpose: why, in words for the person installing. */
  readonly leftUnpreparedBecause?: string;
}

/** The Notion key slot is a file the keeper alone writes, in a folder only root can open. "Prepared"
 *  says that folder is the keeper's and no outside key file is being adopted; "inventory complete"
 *  says every service that could read the key is known. On a fresh install nothing else exists, so
 *  both are true. A prepared slot is never flipped back. An installation that is not yet prepared
 *  is prepared only when its own earlier config proves nobody else uses a Notion key: it was
 *  rendered by this installer, names no Notion consumer outside the engine, and binds no Notion
 *  key file to any agent. Anything else stays as it was for a person to review. */
export function decideNotionSlot(previous: PreviousNotionSlot | undefined): NotionSlotDecision {
  const ready = { prepared: true, inventoryComplete: true, retainedConsumers: [] as NotionSlotDecision["retainedConsumers"] };
  if (!previous) return ready;
  const old = previous.credentials;
  if (old?.prepared === true) {
    const retained = Array.isArray(old.retainedConsumers) ? old.retainedConsumers as NotionSlotDecision["retainedConsumers"] : [];
    return { prepared: true, inventoryComplete: old.inventoryComplete === true, retainedConsumers: retained };
  }
  const held = (reason: string): NotionSlotDecision => ({ prepared: false, inventoryComplete: false,
    retainedConsumers: Array.isArray(old?.retainedConsumers) ? old.retainedConsumers as NotionSlotDecision["retainedConsumers"] : [], leftUnpreparedBecause: reason });
  if (previous.mode !== "rendered") return held("this installation was not set up by the current installer");
  if (Array.isArray(old?.retainedConsumers) && old.retainedConsumers.length > 0) return held("an administrator has recorded services that use a Notion key");
  if (previous.legacyConsumerHosts.some(hosts => hosts.some(h => /notion/i.test(h)))) return held("a service outside the engine is allowed to reach Notion");
  if (previous.bindingSecretKeys.includes("NOTION_TOKEN_FILE")) return held("an agent is set up with its own Notion key file");
  return ready;
}

/** Refuses (throws `ReleaseManifestInvalid`, re-thrown from `imageFor`) when the release names
 *  no image for the keeper's egress proxy, its firewall helper, or any of the three roles. */
export function renderKeeperConfig(
  manifest: ReleaseManifest,
  opts: KeeperConfigOptions,
): KeeperConfig {
  const passwordFile = join(opts.secretsDir, "database-password");
  const workflowPasswordFile = join(opts.secretsDir, "workflow-password");
  const workflowProvisionerPasswordFile = join(opts.secretsDir, "workflow-provisioner-password");
  const financialPasswordFile = join(opts.secretsDir, "financial-database-password");
  const admission = opts.maintenanceAdmission;
  if (!admission || !isAbsolute(admission.hostDirectory) || normalize(admission.hostDirectory) !== admission.hostDirectory || /[\r\n\0$]/.test(admission.hostDirectory) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(admission.installationId) ||
      !Number.isSafeInteger(admission.epoch) || admission.epoch < 1 || admission.epoch > 2147483647)
    throw new Error("Invalid validated maintenance admission identity");
  const managedSecretsDir = join(opts.dir, "secrets");
  const db = {
    host: DB_HOST,
    port: DB_PORT,
    database: opts.pgDatabase,
    user: APP_DATABASE_ROLE,
    passwordFile,
  };
  const financialDb = { ...db, user: FINANCIAL_DATABASE_ROLE, passwordFile: financialPasswordFile };
  const outsideDb = { ...db, user: ENGINE_DATABASE_ROLES.outsideCustody, passwordFile: join(opts.secretsDir, "outside-custody-database-password") };
  if (opts.previousBudgetFinancial) {
    const previousDb = opts.previousBudgetFinancial.db;
    if (opts.previousBudgetFinancial.directory !== "/var/lib/lares/budget-financial" ||
      previousDb.host !== financialDb.host || previousDb.port !== financialDb.port ||
      previousDb.database !== financialDb.database || previousDb.user !== financialDb.user ||
      previousDb.passwordFile !== financialDb.passwordFile)
      throw new Error("Existing financial custody does not use the explicit financial database credential; operator recovery is required.");
  }
  if (opts.previousBudgetNative && !opts.previousBudgetFinancial)
    throw new Error("Existing native custody has no prepared financial custody binding; operator recovery is required.");
  if (opts.previousOutsideCustody) {
    const previous = opts.previousOutsideCustody;
    if (previous.keyFile !== '/var/lib/lares/outside-custody/key' || previous.db.host !== outsideDb.host ||
        previous.db.port !== outsideDb.port || previous.db.database !== outsideDb.database || previous.db.user !== outsideDb.user ||
        previous.db.passwordFile !== outsideDb.passwordFile || !/^[a-f0-9]{64}$/.test(previous.keyFingerprint) ||
        !opts.previousOutsideRouteConsumer || opts.previousOutsideRouteConsumer.name !== previous.routeConsumerName)
      throw new Error("Existing outside custody does not match its prepared Keeper key, database credential, and root-selected route; operator recovery is required.");
  } else if (opts.previousOutsideRouteConsumer) {
    throw new Error("An outside route selection has no prepared custody binding; operator recovery is required.");
  } else if (opts.newOutsideKeyFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(opts.newOutsideKeyFingerprint)) {
    throw new Error("The prepared outside custody key fingerprint is not valid; nothing was written.");
  }
  // First time outside custody is switched on for this installation: a custody block bound to the
  // freshly prepared key and a route consumer with its own address and NO hosts yet.
  const newOutside = !opts.previousOutsideCustody && opts.newOutsideKeyFingerprint !== undefined
    ? { custody: { db: outsideDb, keyFile: "/var/lib/lares/outside-custody/key" as const, keyFingerprint: opts.newOutsideKeyFingerprint,
          routeConsumerName: OUTSIDE_ROUTE_CONSUMER_NAME },
        consumer: { name: OUTSIDE_ROUTE_CONSUMER_NAME, address: deriveKeeperAddress(opts.proxyAddress, opts.subnet), hosts: [] as string[] } }
    : undefined;
  const outsideCustody = opts.previousOutsideCustody ? { ...opts.previousOutsideCustody, db: outsideDb } : newOutside?.custody;
  const outsideConsumer = opts.previousOutsideRouteConsumer ?? newOutside?.consumer;
  const keeperAddress = outsideConsumer?.address ?? deriveKeeperAddress(opts.proxyAddress, opts.subnet);

  const tzEnvironment: Record<string, string> = opts.ownerHomeTz ? { OWNER_HOME_TZ: opts.ownerHomeTz } : {};
  const { leftUnpreparedBecause: _why, ...notionSlot } = decideNotionSlot(opts.previousNotionSlot);
  return {
    publicDoorOrigin: opts.publicDoorOrigin,
    designatedOwnerId: opts.ownerId,
    ...(opts.previousBudgetFinancial ? {
      budgetFinancial: {
        directory: opts.previousBudgetFinancial.directory,
        db: financialDb,
      },
    } : {}),
    ...(opts.previousBudgetNative ? { budgetNative: opts.previousBudgetNative } : {}),
    ...(outsideCustody ? { outsideCustody } : {}),
    // The keeper's own pinned address, so its checks do not depend on outside custody being set up.
    keeperAddress,
    ...(opts.previousGatewayBudget ? { gatewayBudget: opts.previousGatewayBudget } : {}),
    // The installer owns this signer in its protected secrets directory. Keeper reads the
    // exact file through the existing read-only installer-secrets mount; it is never copied.
    vaultConsoleSigningKeyFile: join(opts.secretsDir, "console-vault-signing-key"),
    ...(opts.modelPurposeConsoleSigningKeyFile ? { modelPurposeConsoleSigningKeyFile: opts.modelPurposeConsoleSigningKeyFile } : {}),
    ...(opts.modelPurposeRuntimeDir ? { modelPurposeRuntimeDir: opts.modelPurposeRuntimeDir } : {}),
    // Definitions resolved at runtime on neutral engine images (ADR-0015). "overlay" is the
    // older per-agent-image machinery; a fresh install is never that.
    mode: "rendered",
    project: opts.project,
    dir: opts.dir,
    files: [AGENTS_COMPOSE_FILE],
    agentsDir: opts.agentsDir,
    retiredDir: opts.retiredDir,
    // Door/runtime-control and per-agent gateway secrets are created by the keeper. This path is
    // under its writable same-path root; installer-owned inputs remain under opts.secretsDir and
    // are mounted read-only into the keeper.
    secretsDir: managedSecretsDir,
    // The installer prepares the slot when it can prove nobody else uses a Notion key (see
    // `decideNotionSlot`). It never adopts an external token or widens mounts.
    credentials: {
      ...(opts.credentialAdministrator ? { administrator: opts.credentialAdministrator } : {}),
      slot: "notion:shared", binding: "NOTION_TOKEN_FILE",
      ...notionSlot,
    },
    rolesDir: KEEPER_ROLES_DIR,
    templatesDir: KEEPER_TEMPLATES_DIR,
    backupDir: opts.backupDir,
    db,
    lifecycle: {
      network: opts.network,
      subnet: opts.subnet,
      maintenanceAdmission: admission,
      reservedAddresses: [...new Set([opts.proxyAddress, keeperAddress])],
      composeFile: join(opts.dir, AGENTS_COMPOSE_FILE),
      egressDir: opts.egressDir,
      imageByRole: {
        "chief-of-staff": imageFor(manifest, "chief-of-staff"),
        creative: imageFor(manifest, "creative"),
      },
      // The Notion sync is optional: a release that names no sync-jobs image simply cannot offer it.
      ...(manifest.images["sync-jobs"] === undefined ? {} : { services: { composeFile: join(opts.dir, SERVICES_COMPOSE_FILE), notionSyncImage: imageFor(manifest, "sync-jobs") } }),
      proxyContainer: PROXY_CONTAINER,
      squidImage: imageFor(manifest, "lares-egress-proxy"),
      firewallImage: imageFor(manifest, "lares-firewall-helper"),
      adminDb: { ...db, database: "postgres", user: WORKFLOW_PROVISIONER_ROLE, passwordFile: workflowProvisionerPasswordFile },
      workflowTemplate: "empty_workflow",
      workflowOwner: WORKFLOW_OWNER_ROLE,
      runtime: {
        // Installation-only master switch. ON by default: the create-agent
        // review page lists the schedules an agent will run, and the owner approves that list
        // there. An installer re-run keeps whatever an earlier keeper.json said.
        schedulesLive: opts.previousSchedulesLive ?? true,
        databaseUrl: `postgres://${APP_DATABASE_ROLE}@${DB_HOST}:${DB_PORT}/${opts.pgDatabase}`,
        // Per-agent workflow databases hang off this server URL: `lifecycle.ts` sets the
        // pathname itself, one database per agent, so this one carries none.
        workflowServer: `postgres://${WORKFLOW_RUNTIME_ROLE}@${DB_HOST}:${DB_PORT}/`,
        gatewayUrl: opts.gatewayUrl,
        proxyUrl: PROXY_URL,
        passwordFile,
        workflowPasswordFile,
        // Exact entries remain the compatibility seam for external/existing installations.
        // Fresh on-box installs let the keeper persist and register one budgeted key per agent.
        gatewayKeys: {},
        gatewayMasterKeyFile: join(opts.secretsDir, "gateway-master-key"),
      },
      // Empty on a fresh install, and explicitly so: no integration is switched on yet, so
      // there is nothing to allow out beyond the fleet's own network. An omitted list would
      // silently remove a seal on a later render; an empty one says "none, on purpose".
      egress: {
        endpoints: {},
        legacyConsumers: outsideConsumer ? [outsideConsumer] : [],
        internalNetworks: [opts.subnet],
        directDestinations: [],
        infrastructureHosts: [],
      },
      installationPrepared: true,
      defaultBindings: {
        "chief-of-staff": {
          role: "chief-of-staff",
          // The owner reaches the agent as `ownerId` and ONLY as `ownerId`:
          // `runtime-bindings.ts` accepts no `AGENT_OWNER_USER_ID` in `environment` (its
          // `environmentKeys` enum does not contain it, and a test already pins the refusal),
          // and `compose-agents.ts` sets that variable from this field.
          ownerId: opts.ownerId,
          environment: {
            ...tzEnvironment,
            ...(opts.deadlineCalendarFile ? { DEADLINE_CALENDAR_FILE: DEADLINE_CALENDAR_IN_CONTAINER } : {}),
          },
          mounts: opts.deadlineCalendarFile
            ? [{ source: opts.deadlineCalendarFile, target: DEADLINE_CALENDAR_IN_CONTAINER, readOnly: true }]
            : [],
          secrets: {
            EVE_ROUTE_PASSWORD_FILE: join(opts.secretsDir, "eve-route-password"),
          },
        },
        creative: {
          role: "creative",
          ownerId: opts.ownerId,
          environment: { ...tzEnvironment },
          mounts: [],
          secrets: {
            EVE_ROUTE_PASSWORD_FILE: join(opts.secretsDir, "eve-route-password"),
          },
        },
      },
    },
  };
}
