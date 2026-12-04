// The definition (ADR-0015). An agent is a FOLDER, not an image:
//
//   /srv/lares/agents/<name>/
//     agent.json   this schema — today's declaration plus six fields the builder writes
//     duties.md    what this agent is for, in the owner's words (may be absent)
//     voice.md     how it sounds
//
// This file deliberately does NOT edit manifest.ts. `definitionSchema` is
// `manifestSchema.extend(...)`, so every check manifest.ts already makes still runs, and a
// change there reaches a definition for free.
//
// THE FALLBACK IS LOAD-BEARING. With LARES_DEFINITION_DIR unset — every unit test, every CI
// build, every `eve build` — a service loads its OWN committed agent.json + agent/voice.md and
// an empty duties. That is the NEUTRAL DEFAULT the repo rule requires, and it is what keeps the
// byte-identical gate meaningful: the same code path assembles the persona whether the bytes
// came from a mounted folder or from the image.
//
// No credential reads and no I/O at module scope: eve evaluates this module during `eve build`.
import { createHash } from "node:crypto";
import { readFile, lstat, readlink, open } from "node:fs/promises";
import { join } from "node:path";
import { constants } from "node:fs";
import { z } from "zod";

import { manifestSchema } from "./manifest.js";

/** The keys `manifestSchema` (manifest.ts) knows about, as a Set for O(1) membership tests.
 *  DERIVED, not hand-listed: a definition-only field added to `definitionSchema.extend({...})`
 *  is invisible to this set automatically, so it is stripped by `manifestViewOf`
 *  below without anyone having to remember to update a parallel list here. Shared with
 *  `definition-validate.ts`, which had this same derivation before `manifestViewOf` existed. */
const MANIFEST_KEYS: ReadonlySet<string> = new Set(Object.keys(manifestSchema.shape));

/** The manifest-shaped subset of a definition. `manifest.ts`'s own seams —
 *  `assertDeclarationIntegrity`, `resolveExtensionTool`, `resolveSkillTool` — all parse their
 *  argument against the STRICT `manifestSchema`, which knows nothing of the definition-only
 *  fields (`gender`, `description`, `language`, `duties`, `schedules`, `doors`). Handed a
 *  definition as-is, they throw "Unrecognized keys" on every call, so a caller resolving a
 *  skill or an extension tool against a LOADED DEFINITION (rather than the service's own
 *  static `agent.json` import) strips those fields first. Safe to skip re-validating: a
 *  definition already passed through `definitionSchema` (this file's own `parseDefinition`),
 *  which extends `manifestSchema` field-for-field — nothing this view exposes was left
 *  unchecked on the way in. */
export function manifestViewOf(d: AgentDefinition): unknown {
  return Object.fromEntries(Object.entries(d).filter(([k]) => MANIFEST_KEYS.has(k)));
}

export const DEFAULT_DEFINITION_DIR_ENV = "LARES_DEFINITION_DIR";

/** ADR-0013's five purposes behind any installation prefix. The engine names no
 *  installation, so it cannot check the prefix — the builder supplies it from a setting. */
export const MODEL_ALIAS_RE = /^[a-z0-9]+-(brain|writer|utility|gate|embed)$/;

export const GENDERS = ["female", "male", "agent"] as const;

const doorSchema = z.strictObject({
  kind: z.enum(["slack", "telegram"], {
    error: "a door is slack or telegram; the email door was removed, so delete it from agent.json and choose the agent's mailbox on its Access tab in the console",
  }),
  /** A door may be SAVED while its setup is pending; it may not be switched on until its
   *  secrets exist. `enabled` is that switch; the keeper refuses `true` without
   *  the secret (the door-secret check). */
  enabled: z.boolean().default(true),
  /** Per-door settings the door adapter reads (channel id, chat id, mailbox). NEVER a secret —
   *  secrets are files under /etc/lares/secrets/. */
  settings: z.record(z.string(), z.string()).default({}),
});
export type DoorDeclaration = z.infer<typeof doorSchema>;

const scheduleSchema = z.strictObject({
  on: z.boolean(),
  /** adds times; declared now so a definition written today survives that release. */
  times: z.array(z.string()).optional(),
});

/** One outside (MCP) tool server the owner connected. `name` is also the eve connection
 *  name, so the model sees tools as `<name>__<tool>`. Never put this on a service's neutral
 *  `agent.json`: it is installation data and lives only in a definition. */
export const OUTSIDE_TOOL_NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const outsideToolSchema = z.strictObject({
  name: z.string().regex(OUTSIDE_TOOL_NAME_RE),
  url: z.string().min(1).max(2048),
  /** The owner's words about what this server is for; rendered into the persona. */
  description: z.string().min(1).max(500),
  /** True when the server needs a bearer token; the keeper mounts `<agent>-outside-<name>-token`. */
  token: z.boolean().default(false),
  tools: z.strictObject({
    /** The only tools the agent may see; everything else the server offers stays hidden. */
    allow: z.array(z.string().min(1)).min(1),
    /** The subset of `allow` the connect screen marked as only looking things up. It grants nothing and never makes a tool a
     *  lookup (`levels` alone does that); its one job is limiting what a read-only outside grant may include. */
    read: z.array(z.string().min(1)),
    /** RETIRED, replaced by `levels`.
     *  The schema still accepts the field so an older saved definition loads; nothing reads it, and Keeper drops it on its next save. */
    trusted: z.array(z.strictObject({ tool: z.string().min(1), by: z.string().min(1).max(256), at: z.string().datetime({ offset: true }), pin: z.string().regex(/^[a-f0-9]{64}$/) })).optional(),
    /** The tools the installation's designated owner confirmed as lookups, each with its level (ADR-0037). A tool with no
     *  entry changes something and asks with a card. `by` is who set the level, `at` when, and `pin` the fingerprint of the tool's
     *  description and input schema as the owner saw it (`toolPinHash`): a changed description no longer matches, so the entry is
     *  void. The keeper alone writes it, from the owner's signed-in console session; whatever a saved, imported or agent-authored
     *  definition says here is thrown away. OPTIONAL WITH NO DEFAULT, like `danger`, so an entry without it keeps its hash. */
    levels: z.array(z.strictObject({ tool: z.string().min(1), level: z.enum(["public-lookup", "private-lookup"]), by: z.string().min(1).max(256), at: z.string().datetime({ offset: true }), pin: z.string().regex(/^[a-f0-9]{64}$/) })).optional(),
    /** The danger zone: tools that CHANGE something (no entry in `levels`) which the installation's designated owner let run without
     *  a card, one tool at a time, from the console only. Same record and the same fingerprint binding as `levels`. The keeper alone writes it: whatever a
     *  saved, imported or agent-authored definition says here is thrown away and only the applied, still-matching entries are kept.
     *  OPTIONAL WITH NO DEFAULT, like `levels`. */
    danger: z.array(z.strictObject({ tool: z.string().min(1), by: z.string().min(1).max(256), at: z.string().datetime({ offset: true }), pin: z.string().regex(/^[a-f0-9]{64}$/) })).optional(),
  }),
  runsAt: z.string().min(1).optional(),
});
export type OutsideToolDeclaration = z.infer<typeof outsideToolSchema>;

export const definitionSchema = manifestSchema.extend({
  /** How the console and other agents speak of this agent. Never inferred from a name. */
  gender: z.enum(GENDERS).optional(),
  /** One line, the owner's words, edited as "Description" in the console and used as the Slack app's profile text. */
  description: z.string().optional(),
  /** This agent's default conversation language. ABSENT means "no instruction — follow the
   *  counterpart", which is exactly today's behaviour and is what keeps the byte-identical gate
   *  green. The builder always sets one for a new agent. */
  language: z.string().min(2).optional(),
  /** The duties file's name inside the definition folder. A path, not the text. */
  duties: z.string().default("duties.md"),
  /** name -> on/off (+ times, per schedule). ANDed with EVE_SCHEDULES_LIVE. */
  schedules: z.record(z.string(), scheduleSchema).default({}),
  /** Several per agent, each with its own setup flow. When absent, derived from
   *  the legacy `channels` list, so today's three declarations need no edit. */
  doors: z.array(doorSchema).optional(),
  /** Outside (MCP) tool servers. OPTIONAL WITH NO DEFAULT on purpose: a default of `[]` would
   *  change the hash of every existing definition (`hashOf` hashes the parsed object). */
  outsideTools: z.array(outsideToolSchema).optional(),
  /** Where each kind of unprompted message goes: kind -> ordered doors (`delivery.ts`). OPTIONAL
   *  WITH NO DEFAULT for the same reason as `outsideTools`: a default would change the hash of
   *  every existing definition, and an absent map means "today's doors". Kinds and doors are
   *  checked at save by `definition-validate.ts`, not here, so a newer engine's kind still loads. */
  delivery: z.record(z.string(), z.array(z.string())).optional(),
});

export type AgentDefinition = z.infer<typeof definitionSchema>;

export interface LoadedDefinition {
  definition: AgentDefinition;
  dutiesMd: string;
  voiceMd: string;
  /** `"definition"` = a mounted folder; `"service"` = the image's own neutral files. */
  source: "definition" | "service";
  dir: string;
  hash: string;
}

/** Parse an already-loaded definition. Throws naming the offending field — the whole point is
 *  that a typo fails loudly at save, not at 07:00 in front of a schedule. */
export function parseDefinition(raw: unknown): AgentDefinition {
  const result = definitionSchema.safeParse(raw);
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((i) => `${i.path.length > 0 ? i.path.join(".") : "<root>"}: ${i.message}`)
    .join("; ");
  throw new Error(`invalid agent definition — ${detail}`);
}

/** The doors this definition declares, with the legacy `channels` list as the fallback. */
export function doorsOf(d: AgentDefinition): { kind: string; enabled: boolean }[] {
  if (d.doors) return d.doors.map((x) => ({ kind: x.kind, enabled: x.enabled }));
  return d.channels.map((kind) => ({ kind, enabled: true }));
}

/** Deep, key-sorted clone for canonical JSON. `JSON.stringify(value, keyArray)` is NOT a
 *  recursive key filter — it applies the SAME allowlist at every nesting level, so a top-level
 *  `Object.keys(definition)` allowlist would silently blank out `grants[].capability`,
 *  `autonomy.<capability>`, `schedules.<name>.on`, and every other nested field (verified
 *  against this repo's Node: `JSON.stringify({grants:[{capability:"gmail"}]}, ["grants"])` →
 *  `'{"grants":[{}]}'`). That would make `hashOf` blind to exactly the fields whose drift
 *  matters most — a widened grant, a flipped autonomy level. Sorting keys recursively instead
 *  keeps the hash stable under key order AND sensitive to every field's value. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/** The definition with the owner's "run without asking" switches taken out of each outside tool. */
function withoutRunSwitches(d: AgentDefinition): AgentDefinition {
  return d.outsideTools === undefined ? d
    : { ...d, outsideTools: d.outsideTools.map(({ tools: { trusted: _trusted, levels: _levels, danger: _danger, ...tools }, ...entry }) => ({ ...entry, tools })) };
}

function digestOf(identity: unknown, dutiesMd: string | null, voiceMd: string | null): string {
  const h = createHash("sha256").update(JSON.stringify(canonicalize(identity)));
  if (dutiesMd !== null && voiceMd !== null) h.update("\n--\n").update(dutiesMd).update("\n--\n").update(voiceMd);
  return h.digest("hex");
}

/** Stable identity of the whole definition — the three files together. A stored copy is
 *  compared with it to notice a hand edit; the keeper stores it on every save. */
export function hashOf(loaded: Pick<LoadedDefinition, "definition" | "dutiesMd" | "voiceMd">): string {
  // The owner's switches (`levels`, `danger`, and the retired `trusted`) are NOT part of the identity. Keeper binds a stored credential to this hash,
  // so counting them would make switching a lookup on or off force the token to be reviewed and sent again. They are
  // not credential scope: Keeper re-reads them from the applied definition on every call and checks them against the pin.
  return digestOf(withoutRunSwitches(loaded.definition), loaded.dutiesMd, loaded.voiceMd);
}

/** Fields that only change how the agent talks or when and where it speaks up. An edit to these
 *  alone must not end an open web chat. Every other field, including any added later, counts
 *  towards the access fingerprint (privacy first: when in doubt the chat ends). */
export const TALK_ONLY_FIELDS = ["display", "description", "gender", "language", "duties", "schedules", "delivery"] as const;

/** What a conversation's access depends on: the definition without the talk-only fields and
 *  without the duties and personality texts. The run-without-asking switches STAY IN: turning one
 *  on or off is a "may use" edit and ends open web chats. The `levels` list does not count. */
export function accessHashOf(loaded: Pick<LoadedDefinition, "definition">): string {
  return digestOf(accessViewOf(loaded.definition), null, null);
}

/** The definition without its talk-only fields: the part a conversation's access depends on. */
export function accessViewOf(definition: AgentDefinition): Record<string, unknown> {
  const view: Record<string, unknown> = { ...definition };
  // The owner's tool levels stay out: they are read live and re-checked by Keeper on every call.
  if (definition.outsideTools !== undefined)
    view.outsideTools = definition.outsideTools.map(({ tools: { levels: _levels, ...tools }, ...entry }) => ({ ...entry, tools }));
  for (const key of TALK_ONLY_FIELDS) delete view[key];
  return view;
}

/** What a waiting approval card's policy fingerprint binds to (ADR-0036 rule 7): the access view of the applied
 *  definition and the stored access fingerprint, so a talk-only edit keeps the card and any "may use" edit,
 *  a run-without-asking switch included, ends it. A row with no access fingerprint yet binds the whole
 *  definition and its whole hash, as before (stricter, never looser). */
export function approvalPolicyDefinition(definition: AgentDefinition, row: { hash: unknown; access_hash?: unknown }):
    { definition: Record<string, unknown>; accessHash: string } | { definition: AgentDefinition; hash: string } {
  if (typeof row.access_hash === "string" && /^[a-f0-9]{64}$/.test(row.access_hash))
    return { definition: accessViewOf(definition), accessHash: row.access_hash };
  if (typeof row.hash !== "string" || row.hash === "") throw new Error("definition: approval policy has no fingerprint");
  return { definition, hash: row.hash };
}

async function readOr(path: string, fallback: string | null): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (fallback === null) throw new Error(`definition: cannot read ${path}: ${(err as Error).message}`);
    return fallback;
  }
}

/** Load this agent's definition. With `LARES_DEFINITION_DIR` set, the mounted folder is the only
 *  truth — a missing or malformed `agent.json` THROWS rather than falling back, because a silent
 *  fallback to the image's neutral persona is exactly the half-configured state ADR-0015 rule 8
 *  forbids. The definition cache is what turns that throw into "keep running on the last valid one". */
export async function loadDefinition(opts: { serviceDir: string; env?: NodeJS.ProcessEnv }): Promise<LoadedDefinition> {
  const env = opts.env ?? process.env;
  const mounted = env[DEFAULT_DEFINITION_DIR_ENV];
  const fromFolder = typeof mounted === "string" && mounted.trim() !== "";
  const dir = fromFolder ? mounted : opts.serviceDir;
  const source: LoadedDefinition["source"] = fromFolder ? "definition" : "service";

  // Pin one generation, never resolve the three root aliases independently. Plain folders
  // remain supported; recheck after their read to detect a concurrent first publication.
  const files = fromFolder ? await readDefinitionFiles(dir) : null;
  const raw = files ? files["agent.json"] : await readOr(join(dir, "agent.json"), null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`definition: ${join(dir, "agent.json")} is not valid JSON: ${(err as Error).message}`);
  }
  const definition = parseDefinition(parsed);

  // The service fallback keeps today's layout: voice at agent/voice.md, no duties in the image.
  if (fromFolder && definition.duties !== "duties.md") throw new Error("definition: duties must be duties.md");
  const voicePath = fromFolder ? join(dir, "voice.md") : join(dir, "agent", "voice.md");
  const dutiesPath = fromFolder ? join(dir, definition.duties) : join(dir, "agent", definition.duties);

  const voiceMd = files ? files["voice.md"] : await readOr(voicePath, null);
  const dutiesMd = files ? files["duties.md"] : await readOr(dutiesPath, "");
  return { definition, dutiesMd, voiceMd, source, dir, hash: hashOf({ definition, dutiesMd, voiceMd }) };
}

/** Validate the entire path before any definition read. Generation files are regular files;
 * only the fixed .current pointer may be a symlink. Never follow user-supplied paths outside
 * the mounted folder. Staged generations are invisible until the pointer rename. */
export async function definitionSnapshotDir(dir: string): Promise<string> {
  const root = await lstat(dir);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("definition: unsafe root");
  let target: string;
  try { target = await readlink(join(dir, ".current")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    for (const name of ["agent.json", "duties.md", "voice.md"]) {
      try { const st = await lstat(join(dir, name)); if (!st.isFile() || st.isSymbolicLink()) throw new Error("definition: unsafe plain file"); }
      catch (e) { if (name !== "duties.md" || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    return dir;
  }
  if (!/^\.generations\/[0-9a-f-]{36}$/.test(target)) throw new Error("definition: unsafe generation pointer");
  for (const path of [join(dir, ".generations"), join(dir, target)]) {
    const st = await lstat(path); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("definition: unsafe generation");
  }
  const snapshot = join(dir, target);
  for (const name of ["agent.json", "duties.md", "voice.md"]) {
    const st = await lstat(join(snapshot, name)); if (!st.isFile() || st.isSymbolicLink()) throw new Error("definition: unsafe generation file");
  }
  return snapshot;
}

export type DefinitionFileContents = Record<"agent.json" | "duties.md" | "voice.md", string>;
/** Read a coherent keeper publication while permitting atomic editors to replace any root
 * alias with a regular file. Such replacements are owner-authored overrides. A keeper save
 * journals its alias conversion; readers never combine overrides with a half-published save.
 * Each open is NOFOLLOW and retains its descriptor across an editor's atomic rename. */
export async function readDefinitionFiles(dir: string): Promise<DefinitionFileContents> {
  const marker = join(dir, ".publishing");
  async function idle(): Promise<void> {
    try { await lstat(marker); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
    throw new Error("definition: publication interrupted or in progress; keeper recovery required");
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    await idle();
    const snapshot = await definitionSnapshotDir(dir);
    const files = {} as DefinitionFileContents;
    let overrides = snapshot === dir;
    const identity: Array<{path: string; ino: number; mtimeMs: number; size: number}> = [];
    for (const name of ["agent.json", "duties.md", "voice.md"] as const) {
      const rootPath = join(dir, name);
      let path = join(snapshot, name);
      let st;
      try { st = await lstat(rootPath); }
      catch (e) { if (snapshot === dir && name === "duties.md" && (e as NodeJS.ErrnoException).code === "ENOENT") { files[name] = ""; continue; } throw e; }
      if (st.isSymbolicLink()) {
        if (snapshot === dir || await readlink(rootPath) !== `.current/${name}`) throw new Error("definition: unsafe root alias");
      } else {
        if (!st.isFile()) throw new Error("definition: unsafe root file");
        overrides = true;
        path = rootPath; // Atomic hand-edit override, intentionally takes precedence.
      }
      identity.push({path: rootPath, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size});
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { if (!(await file.stat()).isFile()) throw new Error("definition: unsafe file"); files[name] = await file.readFile("utf8"); }
      finally { await file.close(); }
    }
    await idle();
    if (overrides && await definitionSnapshotDir(dir) !== snapshot) continue;
    let changed = false;
    for (const previous of identity) {
      const now = await lstat(previous.path);
      if (now.ino !== previous.ino || now.mtimeMs !== previous.mtimeMs || now.size !== previous.size) changed = true;
    }
    if (!changed) return files;
  }
  throw new Error("definition: files changed repeatedly during read; retry next session");
}
