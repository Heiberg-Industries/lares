import { describe, expect, it } from 'vitest';
import { admitSpeaker } from '../src/room-admission.js';

const base = { human: true, allowed: false, privateChat: false, mention: true, payer: true };

describe('who may start a turn', () => {
  it('admits an allowed person anywhere', () => {
    expect(admitSpeaker({ ...base, allowed: true })).toBe('allowed');
    expect(admitSpeaker({ ...base, allowed: true, privateChat: true, mention: false })).toBe('allowed');
  });
  it('admits someone else only by a mention in a shared room', () => {
    expect(admitSpeaker(base)).toBe('room-other');
  });
  it('starts nothing for someone else in a direct message, without a mention, as a bot, or with no payer', () => {
    expect(admitSpeaker({ ...base, privateChat: true })).toBe('refuse');
    expect(admitSpeaker({ ...base, mention: false })).toBe('refuse');
    expect(admitSpeaker({ ...base, human: false })).toBe('refuse');
    expect(admitSpeaker({ ...base, human: false, allowed: true })).toBe('refuse');
    expect(admitSpeaker({ ...base, payer: false })).toBe('refuse');
  });
});
