/** HAND-RUN ONLY. The LIVE check of what the console's Karakeep "Check" button believes:
 * a real Karakeep answers `GET /api/v1/users/me` with 200 and an account id for a right key and 401 for a wrong
 * one, and the call reads no bookmark. A fixture only says what we believe Karakeep does; this says what it does.
 *
 *   KARAKEEP_URL=https://bookmarks.example.com KARAKEEP_API_KEY_FILE=/path/to/key \
 *     pnpm -C services/keeper exec tsx tests/live/karakeep.live.mts
 *
 * Optional: EGRESS_PROXY_URL (the proxy a public address is reached through; leave unset to go direct).
 * Exit 0 only when the right key gives "ok" AND a wrong key gives "refused". Never prints the key. */
import { readFileSync } from 'node:fs';
import { classifyAddress, connectorById } from '../../lib/connectors.js';

const url = process.env.KARAKEEP_URL, keyFile = process.env.KARAKEEP_API_KEY_FILE;
if (!url || !keyFile) { console.error('Set KARAKEEP_URL and KARAKEEP_API_KEY_FILE'); process.exit(2); }
const key = readFileSync(keyFile, 'utf8').trim();
const connector = connectorById('karakeep')!;
const target = await classifyAddress(url, async () => undefined);
const base = { address: target.address, kind: target.kind, ...(process.env.EGRESS_PROXY_URL ? { proxyUrl: process.env.EGRESS_PROXY_URL } : {}) };
const right = await connector.check({ ...base, key });
const wrong = await connector.check({ ...base, key: `${key}-wrong` });
console.log(JSON.stringify({ address: target.address, kind: target.kind, rightKey: right, wrongKey: wrong }));
if (right !== 'ok' || wrong !== 'refused') process.exit(1);
