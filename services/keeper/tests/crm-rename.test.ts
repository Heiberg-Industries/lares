import { expect, it } from 'vitest';
import { renameCrmInDefinition } from '../lib/crm-rename.js';
const old = {
  name: 'a', grants: [{ capability: 'gmail', scope: 'write' }, { capability: 'twenty', scope: 'write-with-confirm' }],
  autonomy: { gmail: 'gated', twenty: 'autonomous' },
  skills: [{ name: 'commercial', requires: [{ capability: 'twenty', scope: 'read' }] }, { name: 'other', requires: [{ capability: 'gmail', scope: 'read' }] }],
};
it('renames grants, autonomy keys and skill requirements, and nothing else', () => {
  const r = renameCrmInDefinition(old);
  expect(r.changed).toBe(true);
  expect(r.definition).toEqual({
    name: 'a', grants: [{ capability: 'gmail', scope: 'write' }, { capability: 'crm', scope: 'write-with-confirm' }],
    autonomy: { gmail: 'gated', crm: 'autonomous' },
    skills: [{ name: 'commercial', requires: [{ capability: 'crm', scope: 'read' }] }, old.skills[1]],
  });
  expect(JSON.stringify(old)).toContain('twenty'); // the input is not changed
});
it('is safe twice: a renamed definition comes back as the same object, unchanged', () => {
  const once = renameCrmInDefinition(old).definition;
  const twice = renameCrmInDefinition(once);
  expect(twice.changed).toBe(false);
  expect(twice.definition).toBe(once);
});
it('keeps an explicit crm entry instead of doubling it', () => {
  const r = renameCrmInDefinition({ grants: [{ capability: 'twenty', scope: 'read' }, { capability: 'crm', scope: 'write' }], autonomy: { twenty: 'never', crm: 'gated' } });
  expect(r.definition).toEqual({ grants: [{ capability: 'crm', scope: 'write' }], autonomy: { crm: 'gated' } });
});
it('leaves anything that is not an object alone', () => { expect(renameCrmInDefinition('x')).toEqual({ definition: 'x', changed: false }); });
