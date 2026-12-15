/**
 * Shared by the rehearsal's check files. Reads the rehearsal config the runner names in
 * REHEARSAL_CONFIG (KEY=value lines, on the throwaway server) and the files it points at.
 * Nothing about an installation lives in this repository: every token, channel, address and
 * prompt is read from a file on the server. Never prints a value that came from a file.
 */
import { readFileSync } from 'node:fs';

export class CheckFailed extends Error {}

const parse = (): Record<string, string> => {
  const file = process.env['REHEARSAL_CONFIG'];
  if (!file) throw new CheckFailed('REHEARSAL_CONFIG is not set (the rehearsal runner sets it)');
  const out: Record<string, string> = {};
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { throw new CheckFailed('the rehearsal config file cannot be read'); }
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
};

let loaded: Record<string, string> | undefined;
const config = (): Record<string, string> => (loaded ??= parse());

/** The config's own value for KEY (a path or a plain setting). */
export function setting(key: string): string {
  const v = config()[key];
  if (!v) throw new CheckFailed(`the rehearsal config has no ${key}`);
  return v;
}

/** The trimmed text of the file the config names under KEY. */
export function fileValue(key: string): string {
  const path = setting(key);
  try {
    const v = readFileSync(path, 'utf8').trim();
    if (!v) throw new Error('empty');
    return v;
  } catch {
    throw new CheckFailed(`the file named by ${key} is missing or empty`);
  }
}

/** Every value the config names or holds (each file's text, each line, each KEY=value value), replaced in TEXT.
 * An unexpected error (a browser call log, say) can quote what was typed into a page; nothing read from a file is printed. */
function redact(text: string): string {
  const values = new Set<string>();
  const add = (v: string | undefined): void => { const t = v?.trim(); if (t && t.length >= 4) values.add(t); };
  let entries: [string, string][] = [];
  try { entries = Object.entries(config()); } catch { /* no config: nothing to redact */ }
  for (const [, v] of entries) {
    add(v);
    let body = '';
    try { body = readFileSync(v, 'utf8'); } catch { continue; }
    add(body);
    for (const line of body.split('\n')) { add(line); const at = line.indexOf('='); if (at > 0) add(line.slice(at + 1)); }
  }
  let out = text;
  for (const v of [...values].sort((a, b) => b.length - a.length)) out = out.split(v).join('<redacted>');
  return out;
}

/** Run a check body: exit 0 on pass; on failure print one plain line and exit 1. */
export async function runCheck(body: () => Promise<void>): Promise<never> {
  try {
    await body();
    console.log('pass');
    process.exit(0);
  } catch (error) {
    if (!(error instanceof CheckFailed)) console.error(redact(error instanceof Error ? (error.stack ?? error.message).split('\n').slice(0, 12).join('\n') : String(error)));
    console.log(error instanceof CheckFailed ? error.message : 'the check could not finish (its error is printed above)');
    process.exit(1);
  }
}
