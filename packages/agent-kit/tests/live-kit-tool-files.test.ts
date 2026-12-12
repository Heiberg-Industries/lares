/** The helper that finds kit tool files which are not switched off: it sees a live one by name. */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { liveKitToolFiles } from './helpers/own-resolvers.js';

function agentWith(files: Record<string, string>): URL {
  const root = mkdtempSync(join(tmpdir(), 'kit-tools-'));
  const dir = join(root, 'extensions', 'agent-kit', 'tools');
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return pathToFileURL(`${root}/`);
}

const OFF = 'export default { [Symbol.for("eve.disabled-tool")]: true };\n';
const LIVE = 'export default { description: "x", execute: async () => "x" };\n';

describe('liveKitToolFiles', () => {
  it('is empty when every file is switched off', async () => {
    expect(await liveKitToolFiles(agentWith({ 'a.ts': OFF, 'b.ts': OFF }))).toEqual([]);
  });
  it('names a file that is made live', async () => {
    expect(await liveKitToolFiles(agentWith({ 'a.ts': OFF, 'b.ts': LIVE }))).toEqual(['b']);
  });
});
