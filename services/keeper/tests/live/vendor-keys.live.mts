/** HAND-RUN ONLY. The LIVE check of what the console's OpenAI and Mistral "Check" button believes: each vendor answers
 * `GET /v1/models` with 200 and a list for a right key and 401 or 403 for a wrong one, and the call sends none of the
 * owner's data. A fixture only says what we believe the vendors do; this says what they do.
 *
 *   OPENAI_KEY_FILE=/path/to/openai-key MISTRAL_KEY_FILE=/path/to/mistral-key \
 *     pnpm -C services/keeper exec tsx tests/live/vendor-keys.live.mts
 *
 * Either file may be left out to probe only the other vendor. Optional: EGRESS_PROXY_URL (the proxy the keeper reaches
 * the vendors through; leave unset to go direct, which only this probe does).
 * Last hand run: 21 Dec 2026, by the owner, with real keys: PASSED (OpenAI and Mistral: right key "ok", wrong copy "refused").
 * Exit 0 only when every right key gives "ok" AND its wrong copy gives "refused". Never prints a key. */
import { readFileSync } from 'node:fs';
import { checkVendorKey } from '../../lib/connectors.js';

const files = { openai: process.env.OPENAI_KEY_FILE, mistral: process.env.MISTRAL_KEY_FILE } as const;
if (!files.openai && !files.mistral) { console.error('Set OPENAI_KEY_FILE and/or MISTRAL_KEY_FILE'); process.exit(2); }
const proxyUrl = process.env.EGRESS_PROXY_URL;
let failed = false;
for (const vendor of ['openai', 'mistral'] as const) {
  const file = files[vendor];
  if (!file) continue;
  const key = readFileSync(file, 'utf8').trim();
  const right = await checkVendorKey(vendor, { key, direct: true, ...(proxyUrl ? { proxyUrl } : {}) });
  const wrong = await checkVendorKey(vendor, { key: `${key}-wrong`, direct: true, ...(proxyUrl ? { proxyUrl } : {}) });
  console.log(JSON.stringify({ vendor, rightKey: right, wrongKey: wrong }));
  if (right !== 'ok' || wrong !== 'refused') failed = true;
}
if (failed) process.exit(1);
