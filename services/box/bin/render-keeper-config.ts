// services/box/bin/render-keeper-config.ts — the file the keeper boots from, and the
// variables its compose file refuses to start without, both out of the release file
// `ops/install.sh` was given.
//
// WHY THIS IS A COMMAND AND NOT A HEREDOC — the same reason bin/render-stack.ts beside it is
// one, in its own words: the release rules and the configuration's shape are TypeScript, and
// restating either in shell would be two copies free to drift. `lib/keeper-config.ts` imports
// `./release-manifest.js`, the project-wide spelling for a sibling module, which bare `node`
// cannot resolve to the `.ts` file next to it — so this goes through the box's own tsx, exactly
// as `migrate`, `first-owner`, `doctor` and `render-stack` already do.
//
// IT WRITES THREE FILES, NOT STDOUT, so nothing a wrapper prints can end up inside any of them.
//   0. <outFile>.rendered — a hash per setting the installer itself rendered, taken BEFORE the
//      hand-set agent settings of an earlier keeper.json are carried over. `lares doctor` diffs
//      keeper.json against it to find settings nobody but a person wrote. Hashes only, no values.
//   1. keeper.json — read by the keeper container at startup (loadKeeperConfig).
//   2. a compose env file — every `${…:?}` variable compose.lares-keeper.yaml names. Two of
//      them (the keeper's and the squid's images) can only come from the release file, which is
//      why they are rendered here rather than exported by install.sh; the rest are the
//      installation's own paths, handed in below, and are written into the same file so one
//      `--env-file` carries the whole set and `docker compose` has nothing left to guess.
//
// NOTHING HERE TOUCHES A NETWORK, A REGISTRY OR A CONTAINER.
import { createHash } from "node:crypto";
import {financialCustodyConfigSchema,gatewayBudgetConfigSchema,nativeCustodyConfigSchema,outsideCustodyConfigSchema} from "../../keeper/lib/config.js";
import { lifecycleSchema } from "../../keeper/lib/lifecycle-config.js";
import { loadBoundOutsideCustodyKey } from "../../keeper/lib/outside-custody.js";
import { credentialConfigSchema } from "../../keeper/lib/credential-state.js";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, chmodSync, lstatSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReleaseManifest, imageFor } from "../lib/release-manifest.js";
import { decideNotionSlot, keeperAddressFor, renderKeeperConfig, type PreviousNotionSlot } from "../lib/keeper-config.js";
import { provenanceRecord } from "../lib/doctor-parity.js";
import { DEADLINE_CALENDAR_IN_CONTAINER } from "../lib/stack-compose.js";
import { runtimeBindingsSchema } from "../../keeper/lib/runtime-bindings.js";
import type { KeeperConfig } from "../../keeper/lib/config.js";
import type { ReleaseManifest } from "../lib/release-manifest.js";

type KeeperMicrosoft = NonNullable<NonNullable<KeeperConfig["lifecycle"]>["runtime"]["microsoft"]>;
type KeeperGoogle = NonNullable<NonNullable<KeeperConfig["lifecycle"]>["runtime"]["google"]>;

export interface KeeperComposeEnvironmentInput {
  readonly root: string;
  readonly keeperConfig: string;
  readonly socketDir: string;
  readonly hostSocketDir: string;
  readonly egressDir: string;
  readonly secretsDir: string;
  readonly privateStateHostDir?: string;
  readonly outsideCustodyHostDir?: string;
  readonly proxyAddress: string;
  readonly network: string;
  readonly maintenanceAdmission: ValidatedMaintenanceAdmission;
  readonly gatewayAuthority?: { readonly serviceKeyFile: string; readonly policyFile: string };
  /** Decided on the host by the installer: the renderer runs in a container that cannot see the helper's folder. */
  readonly hostHelperEnabled?: boolean;
}

export interface ValidatedMaintenanceAdmission {
  readonly directory: string;
  readonly installationId: string;
  readonly epoch: number;
}

/** Uses the same completed-receipt validator as normal-auth-v3 and returns only the
 *  installation identity needed to bind Keeper's fixed admission command. */
export function validateMaintenanceAdmissionIdentity(prefix: string, subnet: string): ValidatedMaintenanceAdmission {
  if (!isAbsolute(prefix) || resolve(prefix) !== prefix || /[\n\r\0]/.test(prefix))
    throw new Error("Maintenance admission prefix must be absolute and normalized");
  if (!subnet || /[\n\r\0]/.test(subnet)) throw new Error("Maintenance admission subnet is invalid");
  if (process.getuid?.() !== 0 && process.env.LARES_MAINTENANCE_TESTING !== "1")
    throw new Error("Maintenance custody validation requires root");
  const checker = join(dirname(fileURLToPath(import.meta.url)), "..", "ops", "maintenance-custody.py");
  const args = [checker, "validate-identity", prefix, subnet];
  if (process.getuid?.() !== 0 && process.env.LARES_MAINTENANCE_TESTING === "1") args.push("--test-owner");
  const text = execFileSync("python3", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error("Maintenance custody validator returned an invalid identity"); }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Maintenance custody validator returned an invalid identity");
  const identity = value as Record<string, unknown>;
  if (Object.keys(identity).sort().join(",") !== "epoch,installationId" ||
      typeof identity.installationId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identity.installationId) ||
      typeof identity.epoch !== "number" || !Number.isSafeInteger(identity.epoch) || identity.epoch < 1 || identity.epoch > 2147483647)
    throw new Error("Maintenance custody validator returned an invalid identity");
  return {
    directory: join(prefix, "var/lib/lares-maintenance/admission"),
    installationId: identity.installationId,
    epoch: identity.epoch,
  };
}

export function renderKeeperComposeEnvironment(manifest: ReleaseManifest, input: KeeperComposeEnvironmentInput, config: KeeperConfig): string {
  const admission = config.lifecycle?.maintenanceAdmission;
  if (!admission || admission.hostDirectory !== input.maintenanceAdmission.directory ||
      admission.installationId !== input.maintenanceAdmission.installationId || admission.epoch !== input.maintenanceAdmission.epoch)
    throw new Error("Validated maintenance admission does not match keeper.json");
  if (input.gatewayAuthority && (config.gatewayBudget?.serviceKeyFile !== input.gatewayAuthority.serviceKeyFile ||
      config.budgetNative?.reviewedPolicyFile !== input.gatewayAuthority.policyFile))
    throw new Error("Prepared gateway authority does not match keeper.json");
  return [
    "# The keeper's compose variables, written by services/box/ops/install.sh.",
    "# Every name below is one compose.lares-keeper.yaml refuses to start without. The two",
    "# image digests come from the release file this installation was given; the paths are this",
    "# installation's own. Nothing here is a secret — no value, only names and paths.",
    `LARES_KEEPER_IMAGE=${imageFor(manifest, "lares-keeper")}`,
    `LARES_SQUID_IMAGE=${imageFor(manifest, "lares-egress-proxy")}`,
    `LARES_ROOT=${input.root}`,
    `LARES_KEEPER_CONFIG=${input.keeperConfig}`,
    `LARES_SOCKET_DIR=${input.socketDir}`,
    `LARES_HOST_SOCKET_DIR=${input.hostSocketDir}`,
    // The host helper's socket folder (ops/lares-host-helper.socket) sits beside the keeper's own. The installer
    // turns the helper on before it calls this, and says here whether that worked. If not, the mount is inert.
    ...(input.hostHelperEnabled === true ? [
      `LARES_HOST_HELPER_DIR=${join(dirname(input.hostSocketDir), "lares-host-helper")}`,
      "LARES_HOST_HELPER_TARGET=/run/lares-host-helper",
    ] : ["LARES_HOST_HELPER_DIR=/dev/null", "LARES_HOST_HELPER_TARGET=/run/lares-unused-host-helper"]),
    `LARES_EGRESS_DIR=${input.egressDir}`,
    `LARES_DATABASE_PASSWORD_FILE=${join(input.secretsDir, "database-password")}`,
    `LARES_FINANCIAL_DATABASE_PASSWORD_FILE=${join(input.secretsDir, "financial-database-password")}`,
    `LARES_WORKFLOW_PROVISIONER_PASSWORD_FILE=${join(input.secretsDir, "workflow-provisioner-password")}`,
    `LARES_WORKFLOW_RUNTIME_PASSWORD_FILE=${join(input.secretsDir, "workflow-password")}`,
    `LARES_GATEWAY_MASTER_KEY_FILE=${join(input.secretsDir, "gateway-master-key")}`,
    `LARES_EVE_ROUTE_PASSWORD_FILE=${join(input.secretsDir, "eve-route-password")}`,
    `LARES_VAULT_SIGNING_KEY_FILE=${join(input.secretsDir, "console-vault-signing-key")}`,
    `LARES_OUTSIDE_CUSTODY_PASSWORD_FILE=${join(input.secretsDir, "outside-custody-database-password")}`,
    `LARES_PRIVATE_STATE_HOST_DIR=${input.privateStateHostDir ?? "/var/lib/lares"}`,
    `LARES_OUTSIDE_CUSTODY_KEY_FILE=${config.outsideCustody ? join(input.privateStateHostDir ?? "/var/lib/lares", "outside-custody/key") : "/dev/null"}`,
    `LARES_OUTSIDE_CUSTODY_KEY_TARGET=${config.outsideCustody ? "/var/lib/lares/outside-custody/key" : "/run/lares-unused-outside-key"}`,
    ...(input.gatewayAuthority ? [
      `LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE=${input.gatewayAuthority.serviceKeyFile}`,
      `LARES_NATIVE_POLICY_FILE=${input.gatewayAuthority.policyFile}`,
      `LARES_GATEWAY_BUDGET_SERVICE_KEY_TARGET=${input.gatewayAuthority.serviceKeyFile}`,
      `LARES_NATIVE_POLICY_TARGET=${input.gatewayAuthority.policyFile}`,
    ] : [
      "LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE=/dev/null",
      "LARES_NATIVE_POLICY_FILE=/dev/null",
      "LARES_GATEWAY_BUDGET_SERVICE_KEY_TARGET=/run/secrets/gateway-budget-unused-key",
      "LARES_NATIVE_POLICY_TARGET=/etc/lares/native-policy-unused.json",
    ]),
    ...(config.modelPurposeConsoleSigningKeyFile ? [`LARES_MODEL_PURPOSE_SIGNING_KEY_FILE=${config.modelPurposeConsoleSigningKeyFile}`] : []),
    `LARES_PROXY_ADDRESS=${input.proxyAddress}`,
    // The keeper is pinned to one address so the outside route's source address is really its own.
    `LARES_KEEPER_ADDRESS=${keeperAddressFor(config, input.proxyAddress)}`,
    `LARES_NETWORK=${input.network}`,
    `LARES_MAINTENANCE_ADMISSION_DIR=${input.maintenanceAdmission.directory}`,
    `LARES_MAINTENANCE_INSTALLATION_ID=${input.maintenanceAdmission.installationId}`,
    `LARES_MAINTENANCE_EPOCH=${input.maintenanceAdmission.epoch}`,
    "",
  ].join("\n");
}

/** Positional on purpose, like render-stack's: install.sh passes paths it built itself, and a
 *  flag parser here would be one more place for the two to disagree about a name. */
const ARGUMENTS = [
  "releaseFile",
  "outFile", // where keeper.json is written NOW (install.sh gives a neighbouring .partial)
  "envOutFile", // where the compose env file is written now (likewise)
  "keeperConfig", // where keeper.json will LIVE — what LARES_KEEPER_CONFIG must name
  "project",
  "root",
  "agentsDir",
  "retiredDir",
  "backupDir",
  "egressDir",
  "secretsDir",
  "socketDir",
  "hostSocketDir",
  "network",
  "subnet",
  "proxyAddress",
  "gatewayUrl",
  "pgDatabase",
  "ownerId",
  "credentialAdministrator",
  "domain", // the installation's public domain; becomes publicDoorOrigin (https://<domain>)
  "ownerHomeTz", // the owner's time zone, "" when unknown
  "maintenancePrefix", // host prefix whose completed custody receipt is validated before reads
  "outsideKeyFingerprint", // SHA-256 of the outside custody key the installer just prepared, "" when it prepared none
] as const;

const HELP_TEXT = [
  `pnpm -C services/box render-keeper-config ${ARGUMENTS.map((a) => `<${a}>`).join(" ")}`,
  "",
  "Renders this installation's keeper configuration from a release file and writes it to",
  "<outFile>, together with the compose variables compose.lares-keeper.yaml requires, written",
  "to <envOutFile>. Refuses, naming what is wrong, when the release file is not readable, is",
  "not a release, names an image by anything but a digest, or names no image for the keeper,",
  "its egress proxy, its firewall helper or one of the three roles.",
  "",
  "The Notion key slot is prepared here when nothing else could be using a Notion key: always on",
  "a fresh install, and on an existing one whose earlier keeper.json was rendered by this installer",
  "and names no other Notion user. A prepared slot is never switched back. Otherwise it is left",
  "unprepared and a line says why. Existing external token files are never adopted; the",
  "installation secret mount stays read-only.",
  "",
  "Exit codes:",
  "  0  both files were written",
  "  1  refused — nothing was written (including an existing keeper.json that is not valid JSON)",
].join("\n");

export function main(argv: readonly string[], out: (s: string) => void, gatewayAuthority?: { serviceKeyFile: string; policyFile: string }): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    out(HELP_TEXT);
    return 0;
  }
  // One optional trailing argument after the named ones: "1" when the host helper's folder exists on the host.
  const hostHelperArg = argv.length === ARGUMENTS.length + 1 ? argv[ARGUMENTS.length] : undefined;
  if (argv.length !== ARGUMENTS.length && hostHelperArg === undefined) {
    out(
      `render-keeper-config needs ${ARGUMENTS.length} arguments and was given ${argv.length}.\n\n${HELP_TEXT}`,
    );
    return 1;
  }
  const at = (name: (typeof ARGUMENTS)[number]): string => argv[ARGUMENTS.indexOf(name)]!;
  const maintenanceAdmission = validateMaintenanceAdmissionIdentity(at("maintenancePrefix"), at("subnet"));

  if (!credentialConfigSchema.shape.administrator.safeParse(at("credentialAdministrator")).success) {
    out("Configure one credential administrator email; nothing was written");
    return 1;
  }
  const manifest = parseReleaseManifest(readFileSync(at("releaseFile"), "utf8"));

  // An earlier keeper.json may hold settings the installer never renders and other commands
  // wrote (the Google mail and calendar block). Read it BEFORE anything is written. A file that
  // exists but cannot be read as JSON is refused outright: carrying nothing over would silently
  // wipe those settings, and the previous file is left untouched for the owner to repair.
  const previous = readPrevious(at("keeperConfig"));
  if (previous.outsideCustody) {
    const keyPath = join(at("maintenancePrefix"), "var/lib/lares/outside-custody/key");
    if (process.getuid?.() !== 0 && process.env.LARES_MAINTENANCE_TESTING === "1") {
      // Test fixtures run as an ordinary user, so the root-ownership checks cannot pass; the
      // file must still hold the key the earlier keeper.json committed to.
      if (createHash("sha256").update(readFileSync(keyPath)).digest("hex") !== previous.outsideCustody.keyFingerprint)
        throw new Error("Outside credential is not available");
    } else {
      const key = loadBoundOutsideCustodyKey(keyPath, previous.outsideCustody.keyFingerprint);
      key.fill(0);
    }
  }
  // The installer prepared a key on this run (host side, because it needs root and python) and
  // hands over only its fingerprint, which the same script just read from the preparing command.
  // renderKeeperConfig refuses anything that is not a SHA-256; the keeper itself checks the file
  // against it at every start, so a wrong value stops the keeper and never widens anything.
  const newOutsideKeyFingerprint = previous.outsideCustody ? "" : at("outsideKeyFingerprint");

  // The deadline calendar, bound for the chief of staff only when it is a plain file. The keeper
  // refuses a symlink in verifyBindingSources, which would block every later change to every
  // agent, so anything else is left out with a warning rather than bound.
  const calendarPath = join(at("root"), "installation", "deadline-calendar.json");
  let deadlineCalendarFile: string | undefined;
  if (existsSync(calendarPath) || isLink(calendarPath)) {
    if (lstatSync(calendarPath).isFile()) deadlineCalendarFile = calendarPath;
    else
      out(
        `Warning: ${calendarPath} is not a plain file (a link or a folder), so the chief of staff was NOT given the deadline calendar. Replace it with a regular file and run the installer again.`,
      );
  }

  const modelPurposeKeyFile = optionalModelPurposeKey(join(at("secretsDir"), "console-model-purpose-signing-key"));
  const config = renderKeeperConfig(manifest, {
    ...(previous.budgetFinancial?{previousBudgetFinancial:previous.budgetFinancial}:{}),
    ...(previous.budgetNative?{previousBudgetNative:previous.budgetNative}:{}),
    ...(previous.gatewayBudget?{previousGatewayBudget:previous.gatewayBudget}:{}),
    ...(previous.outsideCustody?{previousOutsideCustody:previous.outsideCustody}:{}),
    ...(previous.outsideRouteConsumer?{previousOutsideRouteConsumer:previous.outsideRouteConsumer}:{}),
    ...(newOutsideKeyFingerprint?{newOutsideKeyFingerprint}:{}),
    ...(previous.notionSlot?{previousNotionSlot:previous.notionSlot}:{}),
    modelPurposeConsoleSigningKeyFile: modelPurposeKeyFile,
    modelPurposeRuntimeDir: modelPurposeKeyFile ? join(at("socketDir"), "model-purpose") : null,
    project: at("project"),
    network: at("network"),
    subnet: at("subnet"),
    maintenanceAdmission: {
      hostDirectory: maintenanceAdmission.directory,
      installationId: maintenanceAdmission.installationId,
      epoch: maintenanceAdmission.epoch,
    },
    proxyAddress: at("proxyAddress"),
    dir: at("root"),
    agentsDir: at("agentsDir"),
    retiredDir: at("retiredDir"),
    backupDir: at("backupDir"),
    egressDir: at("egressDir"),
    secretsDir: at("secretsDir"),
    pgDatabase: at("pgDatabase"),
    gatewayUrl: at("gatewayUrl"),
    ownerId: at("ownerId"),
    credentialAdministrator: at("credentialAdministrator"),
    publicDoorOrigin: `https://${at("domain")}`,
    ...(at("ownerHomeTz") ? { ownerHomeTz: at("ownerHomeTz") } : {}),
    ...(previous.schedulesLive !== undefined ? { previousSchedulesLive: previous.schedulesLive } : {}),
    ...(deadlineCalendarFile ? { deadlineCalendarFile } : {}),
  });
  const notionSlot = decideNotionSlot(previous.notionSlot);
  if (notionSlot.leftUnpreparedBecause)
    out(`The Notion key slot was left unprepared: ${notionSlot.leftUnpreparedBecause}. Nothing else is affected; review it before adding a Notion key.`);
  // What the installer itself decided, recorded before anything carried from the old file is added.
  const rendered = provenanceRecord(config);
  carryHandSetBindings(config, previous.defaultBindings);
  if (previous.microsoft !== undefined) config.lifecycle!.runtime.microsoft = previous.microsoft;
  if (previous.google !== undefined) config.lifecycle!.runtime.google = previous.google;
  if (gatewayAuthority && (config.gatewayBudget?.serviceKeyFile !== gatewayAuthority.serviceKeyFile ||
      config.budgetNative?.reviewedPolicyFile !== gatewayAuthority.policyFile))
    throw new Error("Prepared gateway authority does not match keeper.json; nothing was written");
  // Budget setup has bound the keeper to its service key and policy. A re-render (a re-run of the
  // installer, `lares update`) keeps those lines, or the keeper would lose both mounts.
  const keptAuthority = gatewayAuthority ?? (config.gatewayBudget && config.budgetNative?.reviewedPolicyFile
    ? { serviceKeyFile: config.gatewayBudget.serviceKeyFile, policyFile: config.budgetNative.reviewedPolicyFile } : undefined);

  // Compute both complete outputs before the first byte is written.
  const env = renderKeeperComposeEnvironment(manifest, {
    root: at("root"), keeperConfig: at("keeperConfig"), socketDir: at("socketDir"),
    hostSocketDir: at("hostSocketDir"), egressDir: at("egressDir"), secretsDir: at("secretsDir"),
    privateStateHostDir: join(at("maintenancePrefix"), "var/lib/lares"),
    proxyAddress: at("proxyAddress"), network: at("network"), gatewayAuthority: keptAuthority,
    maintenanceAdmission, hostHelperEnabled: hostHelperArg === "1",
  }, config);

  // 0600, and chmod'd as well as passed as a mode: `mode:` is masked by the caller's umask, and
  // install.sh sets `umask 077`, so a wider mode asked for here would silently not happen. This file names every path this installation keeps a secret at, and
  // the only process that reads it is the keeper container, which compose.lares-keeper.yaml
  // runs as `user: '0:0'`. Nothing but root has any use for it, so nothing but root gets it.
  writeFileSync(`${at("outFile")}.rendered`, `${JSON.stringify(rendered, null, 2)}\n`, { mode: 0o600 });
  chmodSync(`${at("outFile")}.rendered`, 0o600);
  writeFileSync(at("outFile"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(at("outFile"), 0o600);

  // The variables compose.lares-keeper.yaml names with `:?`. Every one of them is written
  // here, in one file, so `docker compose --env-file` carries the whole set: a variable left to
  // the shell's environment is one a later change can drop without anything noticing until an
  // install fails on a box.
  writeFileSync(at("envOutFile"), env, { mode: 0o640 });
  chmodSync(at("envOutFile"), 0o640);
  return 0;
}

/** Environment keys and mount targets the installer decides on every run. A previous value for
 *  one of these is never carried: the installer's new value (or its absence) wins. */
const INSTALLER_ENVIRONMENT_KEYS = new Set(["OWNER_HOME_TZ", "DEADLINE_CALENDAR_FILE"]);
const INSTALLER_MOUNT_TARGETS = new Set([DEADLINE_CALENDAR_IN_CONTAINER]);

/** Keeps the environment values and mounts an owner set by hand in the previous keeper.json's
 *  default bindings, so a re-run does not wipe them. Only what still passes the keeper's own
 *  binding check is kept; anything else is dropped with one line naming the key (never the
 *  value). Secrets, owner and role are never read from the previous file. */
function carryHandSetBindings(config: KeeperConfig, previous: PreviousBindings | undefined): void {
  const defaults = config.lifecycle?.defaultBindings;
  if (!defaults || !previous) return;
  for (const role of Object.keys(defaults) as (keyof typeof defaults)[]) {
    const target = defaults[role];
    const old = previous[role];
    if (!target || !old) continue;
    const accepts = (candidate: typeof target) => runtimeBindingsSchema.safeParse(candidate).success;
    const mounts = [...target.mounts];
    for (const mount of Array.isArray(old.mounts) ? old.mounts : []) {
      const mountTarget = (mount as { target?: unknown } | null)?.target;
      if (typeof mountTarget === "string" && INSTALLER_MOUNT_TARGETS.has(mountTarget)) continue;
      const candidate = { ...target, mounts: [...mounts, mount as (typeof mounts)[number]] };
      if (accepts(candidate)) mounts.push(mount as (typeof mounts)[number]);
      else process.stderr.write(`Dropped a previous ${role} mount (${typeof mountTarget === "string" ? mountTarget : "unreadable"}) from keeper.json: it no longer passes the keeper's checks.\n`);
    }
    target.mounts = mounts;
    for (const [key, value] of Object.entries(old.environment ?? {})) {
      if (INSTALLER_ENVIRONMENT_KEYS.has(key)) continue;
      const candidate = { ...target, environment: { ...target.environment, [key]: value as string } };
      const parsed = typeof value === "string" ? runtimeBindingsSchema.safeParse(candidate) : undefined;
      if (parsed?.success && key in parsed.data.environment) target.environment = candidate.environment;
      else process.stderr.write(`Dropped the previous ${role} setting ${key} from keeper.json: it no longer passes the keeper's checks.\n`);
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function optionalModelPurposeKey(path: string): string | null {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0)
      throw new Error("Console model-purpose signing key is present but is not a non-empty regular file");
    return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** What the keeper.json already on this host holds that the installer does not decide: the
 *  provider blocks (configured separately) and the schedules switch (the owner may have chosen). */
type PreviousBindings = Record<string, { environment?: Record<string, unknown>; mounts?: unknown[] } | undefined>;

function readPrevious(path: string): { google?: KeeperGoogle; microsoft?: KeeperMicrosoft; schedulesLive?: boolean; budgetFinancial?:KeeperConfig["budgetFinancial"]; budgetNative?:KeeperConfig["budgetNative"]; gatewayBudget?:KeeperConfig["gatewayBudget"]; outsideCustody?:KeeperConfig['outsideCustody']; outsideRouteConsumer?:NonNullable<KeeperConfig['lifecycle']>['egress']['legacyConsumers'][number]; defaultBindings?: PreviousBindings; notionSlot?: PreviousNotionSlot } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${path} exists but cannot be read (${messageOf(err)}). Nothing was written; fix or move it, then run the installer again.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `${path} is not valid JSON, so the provider settings in it cannot be carried over. Nothing was written and the file is untouched. Repair it, or move it aside if you accept losing those settings, then run the installer again.`,
    );
  }
  const financial=(parsed as {budgetFinancial?:unknown}|null)?.budgetFinancial;
  const budgetFinancial=financial===undefined?undefined:financialCustodyConfigSchema.parse(financial);
  const native=(parsed as {budgetNative?:unknown}|null)?.budgetNative;
  const budgetNative=native===undefined?undefined:nativeCustodyConfigSchema.parse(native);
  const gateway=(parsed as {gatewayBudget?:unknown}|null)?.gatewayBudget;
  const gatewayBudget=gateway===undefined?undefined:gatewayBudgetConfigSchema.parse(gateway);
  const outsideRaw=(parsed as {outsideCustody?:unknown}|null)?.outsideCustody;
  const outsideCustody=outsideRaw===undefined?undefined:outsideCustodyConfigSchema.parse(outsideRaw);
  const lifecycleRaw=(parsed as {lifecycle?:unknown}|null)?.lifecycle;
  const lifecycle=outsideCustody&&lifecycleRaw!==undefined?lifecycleSchema.parse(lifecycleRaw):undefined;
  const outsideMatches=outsideCustody?lifecycle?.egress.legacyConsumers.filter(item=>item.name===outsideCustody.routeConsumerName)??[]:[];
  if(outsideCustody&&outsideMatches.length!==1)
    throw new Error(`${path} has outside custody without one exact root-selected route consumer. Nothing was written; restore the matching root selection or use operator recovery before running the installer again.`);
  if (budgetNative && !budgetFinancial)
    throw new Error(`${path} has native custody without a financial custody binding. Nothing was written; restore the matching binding or use operator recovery before running the installer again.`);
  const runtime = (parsed as { lifecycle?: { runtime?: { google?: KeeperGoogle; microsoft?: KeeperMicrosoft; schedulesLive?: unknown } } } | null)
    ?.lifecycle?.runtime;
  const rawBindings = (parsed as { lifecycle?: { defaultBindings?: unknown } } | null)?.lifecycle?.defaultBindings;
  const previousBindings = rawBindings && typeof rawBindings === "object" && !Array.isArray(rawBindings) ? rawBindings as PreviousBindings : undefined;
  const lifecycleParts = (parsed as { lifecycle?: { bindings?: unknown; egress?: { legacyConsumers?: unknown } } } | null)?.lifecycle;
  const bindingMaps = [lifecycleParts?.bindings, rawBindings].filter((m): m is Record<string, { secrets?: unknown }> => !!m && typeof m === "object" && !Array.isArray(m));
  const notionSlot: PreviousNotionSlot = {
    mode: (parsed as { mode?: unknown } | null)?.mode,
    credentials: ((parsed as { credentials?: unknown } | null)?.credentials ?? undefined) as PreviousNotionSlot["credentials"],
    legacyConsumerHosts: (Array.isArray(lifecycleParts?.egress?.legacyConsumers) ? lifecycleParts!.egress!.legacyConsumers as { hosts?: unknown }[] : [])
      .map(c => Array.isArray(c?.hosts) ? c.hosts.filter((h): h is string => typeof h === "string") : []),
    bindingSecretKeys: bindingMaps.flatMap(m => Object.values(m).flatMap(b => b && typeof b.secrets === "object" && b.secrets ? Object.keys(b.secrets) : [])),
  };
  return {
    notionSlot,
    ...(budgetFinancial?{budgetFinancial}:{}),
    ...(budgetNative?{budgetNative}:{}),
    ...(gatewayBudget?{gatewayBudget}:{}),
    ...(outsideCustody?{outsideCustody,outsideRouteConsumer:outsideMatches[0]}:{}),
    ...(runtime?.microsoft ? { microsoft: runtime.microsoft } : {}),
    ...(runtime?.google ? { google: runtime.google } : {}),
    ...(previousBindings ? { defaultBindings: previousBindings } : {}),
    ...(typeof runtime?.schedulesLive === "boolean" ? { schedulesLive: runtime.schedulesLive } : {}),
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2), (s) => process.stdout.write(`${s}\n`));
  } catch (err: unknown) {
    // The refusal sentence is the engine's own (parseReleaseManifest, imageFor), printed as it
    // was written. install.sh never re-words it.
    process.stderr.write(`${messageOf(err)}\n`);
    process.exitCode = 1;
  }
}
