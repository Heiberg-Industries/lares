import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The update rehearsal's dry run needs no server and no Docker; its own test script checks the output.
describe('update rehearsal dry run', () => {
  it('prints every step and check, runs nothing and prints no config value', () => {
    const script = resolve(__dirname, '../../../scripts/rehearsal/update-rehearsal.test.sh');
    const run = spawnSync('sh', [script], { encoding: 'utf8' });
    expect(run.stdout + run.stderr).not.toContain('FAIL');
    expect(run.status).toBe(0);
  });
});
