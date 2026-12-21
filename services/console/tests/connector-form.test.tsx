// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectorForm } from '../components/ConnectorForm';
import type { ConnectorStatus } from '../lib/connector-schema';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const saved: ConnectorStatus = { id: 'karakeep', label: 'Karakeep', state: 'connected', address: 'https://example.com', addressKind: 'public', hasKey: true, disconnectable: true, changedAt: null, changedBy: null, choice: null, choices: [], keyOnly: false };
const show = () => render(<ConnectorForm connector={saved} initial={saved} privateNote="" />);

it('refuses an empty field in replace mode and offers to keep the saved key', async () => {
  const post = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup(); show();
  await user.click(screen.getByRole('button', { name: 'Replace key' }));
  await user.click(screen.getByRole('button', { name: 'Check' }));
  expect(screen.getByText('Enter the new key.')).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Keep saved key' }));
  expect(screen.getByRole('button', { name: 'Replace key' })).toBeTruthy();
  expect(screen.queryByText('Enter the new key.')).toBeNull();
});

it('sends the new key when one is typed', async () => {
  const post = vi.fn(async (_u: string, init: { body: string }) => ({ ok: true, json: async () => ({ check: { result: 'ok', message: 'ok' } }), init }));
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup(); show();
  await user.click(screen.getByRole('button', { name: 'Replace key' }));
  await user.type(document.querySelector('input[type=password]')!, 'new-key');
  await user.click(screen.getByRole('button', { name: 'Check' }));
  expect(JSON.parse(post.mock.calls[0]![1].body).key).toBe('new-key');
  expect(screen.queryByText('Enter the new key.')).toBeNull();
});

const vendor: ConnectorStatus = { id: 'openai', label: 'OpenAI', state: 'not-connected', address: null, addressKind: null, hasKey: false, disconnectable: true, changedAt: null, changedBy: null, choice: null, choices: [], keyOnly: true };

it('a vendor key row has a key and no address, and checks and saves with the key alone', async () => {
  const post = vi.fn(async (_u: string, init: { body: string }) => ({ ok: true, json: async () => ({ ok: true, check: { result: 'ok', message: 'The check passed.' }, connectors: [] }), init }));
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup();
  render(<ConnectorForm connector={vendor} initial={vendor} privateNote="" />);
  expect(screen.queryByText('Address')).toBeNull();
  await user.type(document.querySelector('input[type=password]')!, 'sk-new');
  await user.click(screen.getByRole('button', { name: 'Check' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  const bodies = post.mock.calls.map(c => JSON.parse(c[1].body));
  expect(bodies[0]).toEqual({ operation: 'check', id: 'openai', key: 'sk-new' });
  expect(bodies[1]).toEqual({ operation: 'save', id: 'openai', key: 'sk-new' });
});

it('a saved vendor key offers Remove key, which sends no address', async () => {
  const post = vi.fn(async (_u: string, init: { body: string }) => ({ ok: true, json: async () => ({ ok: true, connectors: [] }), init }));
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup();
  const saved = { ...vendor, state: 'connected' as const, hasKey: true };
  render(<ConnectorForm connector={saved} initial={saved} privateNote="" />);
  await user.click(screen.getByRole('button', { name: 'Remove key' }));
  expect(JSON.parse(post.mock.calls[0]![1].body)).toEqual({ operation: 'disconnect', id: 'openai' });
});
