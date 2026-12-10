// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectorForm } from '../components/ConnectorForm';
import type { ConnectorStatus } from '../lib/connector-schema';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const saved: ConnectorStatus = { id: 'karakeep', label: 'Karakeep', state: 'connected', address: 'https://example.com', addressKind: 'public', hasKey: true, disconnectable: true, changedAt: null, changedBy: null, choice: null, choices: [], };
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
