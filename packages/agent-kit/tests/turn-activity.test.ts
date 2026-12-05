import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBusy, markTurnOpen, observeTurnActivity, OPEN_TURN_MAX_AGE_MS } from '../src/turn-activity.js';

const env = () => ({ LARES_OPEN_TURN_DIR: join(mkdtempSync(join(tmpdir(), 'turns-')), 'open') });
const ctx = (id: string) => ({ session: { id } });

describe('turn activity', () => {
  it('is idle before any turn', () => expect(isBusy(env())).toBe(false));
  it('is busy from turn start until the turn settles', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    expect(isBusy(e)).toBe(true);
    observeTurnActivity({ type: 'turn.settled' }, ctx('a'), e);
    expect(isBusy(e)).toBe(false);
  });
  it('a turn paused for a person is not busy', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    observeTurnActivity({ type: 'turn.paused' }, ctx('a'), e);
    expect(isBusy(e)).toBe(false);
  });
  it('an answered approval reopens the paused turn at once, before any model step', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    observeTurnActivity({ type: 'turn.paused' }, ctx('a'), e);
    expect(isBusy(e)).toBe(false);
    observeTurnActivity({ type: 'interaction.settled' }, ctx('a'), e);
    expect(isBusy(e)).toBe(true);
    observeTurnActivity({ type: 'turn.settled' }, ctx('a'), e);
    expect(isBusy(e)).toBe(false);
  });
  it('stays busy while another session is still replying', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    observeTurnActivity({ type: 'turn.started' }, ctx('b'), e);
    observeTurnActivity({ type: 'turn.settled' }, ctx('a'), e);
    expect(isBusy(e)).toBe(true);
  });
  it('a turn resumed after an answered approval counts as busy until it settles', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    observeTurnActivity({ type: 'turn.paused' }, ctx('a'), e);
    expect(isBusy(e)).toBe(false);
    markTurnOpen('a', e); // no turn.started follows the answer
    expect(isBusy(e)).toBe(true);
    observeTurnActivity({ type: 'turn.settled' }, ctx('a'), e);
    expect(isBusy(e)).toBe(false);
  });
  it('a marker that vanishes during the scan does not hide the other open turns', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    // A dangling link stands in for a marker removed between the listing and the stat.
    symlinkSync(join(e.LARES_OPEN_TURN_DIR, 'gone'), join(e.LARES_OPEN_TURN_DIR, '00-vanished'));
    expect(isBusy(e)).toBe(true);
  });
  it('a turn that never reported its end stops counting', () => {
    const e = env();
    observeTurnActivity({ type: 'turn.started' }, ctx('a'), e);
    expect(isBusy(e, Date.now() + OPEN_TURN_MAX_AGE_MS + 1000)).toBe(false);
  });
  it('ignores other events and a missing session', () => {
    const e = env();
    observeTurnActivity({ type: 'content.completed' }, ctx('a'), e);
    observeTurnActivity({ type: 'turn.started' }, {}, e);
    expect(isBusy(e)).toBe(false);
  });
});
