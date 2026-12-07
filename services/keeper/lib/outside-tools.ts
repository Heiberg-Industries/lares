// The console's view of an agent's outside tools (ADR-0019): whether each one's key is held (in Keeper
// custody, or as a legacy key file), and the owner's acceptance of new tool descriptions after a locked check.
//
// A key held in custody is asked of the custody store by connection name (names only). A legacy key file
// is read the way the definition check reads it (definitions.ts, `secretExists`): a regular, non-empty file
// that is not a link. Nothing is opened, so nothing about a key — not its length, not a prefix — can reach
// the console.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { z } from 'zod';
import { loadDefinition, OUTSIDE_TOOL_NAME_RE } from '@lares/agent-kit/definition';
import { outsideSecretName } from '@lares/agent-kit/outside-tools';
import { KeeperRefusedError, registerAction } from './actions.js';
import { plainDirectory } from './definition-files.js';

const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

export interface OutsideToolKey {
  tool: string;
  needsKey: boolean;
  /** Only for a tool that needs a key. null: the keeper could not tell (never "missing" by guess). */
  keyPresent?: boolean | null;
  /** Where a present key is held. Custody is how a key is held now; a file is the older way. */
  keyHeldIn?: 'custody' | 'file';
}

/** true / false from the file's type and size only; null when the folder itself cannot be read. */
export function keyFilePresent(path: string): boolean | null {
  try {
    const s = lstatSync(path);
    return s.isFile() && !s.isSymbolicLink() && s.size > 0;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : null;
  }
}

export function registerOutsideToolActions(o: {
  pool: Pool; agentsDir: string; secretsDir: string;
  /** Names of the agent's connections whose key is held in custody. Absent when custody is off. */
  outsideCustodyHeld?: (agent: string) => Promise<readonly string[]>;
}): void {
  registerAction({
    name: 'outside.status',
    input: z.strictObject({ name: z.string().regex(NAME_RE) }),
    run: async ({ name }): Promise<{ tools: OutsideToolKey[] }> => {
      const dir = join(o.agentsDir, name);
      try { plainDirectory(dir); } catch { throw new KeeperRefusedError('No saved definition for this agent'); }
      const { definition } = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: dir } });
      const wantsKey = (definition.outsideTools ?? []).some(t => t.token);
      // null: custody could not be asked. Then an absent file is "cannot tell", never "missing".
      let held: ReadonlySet<string> | null = new Set();
      if (wantsKey && o.outsideCustodyHeld) {
        try { held = new Set(await o.outsideCustodyHeld(name)); } catch { held = null; }
      }
      return {
        tools: (definition.outsideTools ?? []).map((t): OutsideToolKey => {
          if (!t.token) return { tool: t.name, needsKey: false };
          if (held?.has(t.name)) return { tool: t.name, needsKey: true, keyPresent: true, keyHeldIn: 'custody' };
          const file = keyFilePresent(join(o.secretsDir, outsideSecretName(name, t.name)));
          if (file === true) return { tool: t.name, needsKey: true, keyPresent: true, keyHeldIn: 'file' };
          return { tool: t.name, needsKey: true, keyPresent: held === null ? null : file };
        }),
      };
    },
  });

  // A bare fingerprint is refused. Accepting new descriptions confirms the levels shown with them, so it is ONE action that takes the
  // fingerprint together with every level (`outside.levels.set`, owner only). Accepting the fingerprint alone would move the pin with no
  // level reviewed. The page no longer offers this path; Keeper refuses it too, so the guard is not only in the page.
  registerAction({
    name: 'outside.accept_fingerprint',
    input: z.strictObject({ name: z.string().regex(NAME_RE), tool: z.string().regex(OUTSIDE_TOOL_NAME_RE), expectedHash: z.string().regex(HASH_RE) }),
    successDetail: (r: { tool: string; pinHash: string }) => JSON.stringify({ tool: r.tool, pinHash: r.pinHash }),
    run: async (): Promise<{ name: string; tool: string; pinHash: string }> => {
      throw new KeeperRefusedError('Accepting new descriptions needs the levels that were shown with them. Review the tool and save its levels instead.');
    },
  });
}
