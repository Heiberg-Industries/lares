/** HAND-RUN ONLY. The LIVE check of what the console's CRM "Check" button believes about Twenty:
 * `GET /rest/people?limit=1` with the key as a bearer token answers 200 with JSON for a right key and refuses a
 * damaged one (400 "Unknown token error."), and the call reads one row of a standard object. A fixture only says what we believe Twenty does;
 * this says what it does.
 *
 *   CRM_BASE_URL=https://crm.example.com CRM_KEY_FILE=/path/to/key \
 *     pnpm -C services/keeper exec tsx tests/live/twenty.live.mts
 *
 * Optional: EGRESS_PROXY_URL (the proxy a public address is reached through; leave unset to go direct).
 * Exit 0 only when the right key gives "ok" AND a wrong key gives "refused". Never prints the key. */
import { readFileSync } from 'node:fs';
import { classifyAddress, connectorById } from '../../lib/connectors.js';

const url = process.env.CRM_BASE_URL, keyFile = process.env.CRM_KEY_FILE;
if (!url || !keyFile) { console.error('Set CRM_BASE_URL and CRM_KEY_FILE'); process.exit(2); }
const key = readFileSync(keyFile, 'utf8').trim();
const connector = connectorById('crm')!;
const target = await classifyAddress(url, async () => undefined);
const base = { address: target.address, kind: target.kind, choice: 'twenty', ...(process.env.EGRESS_PROXY_URL ? { proxyUrl: process.env.EGRESS_PROXY_URL } : {}) };
const right = await connector.check({ ...base, key });
const wrong = await connector.check({ ...base, key: `${key}-wrong` });
console.log(JSON.stringify({ address: target.address, kind: target.kind, rightKey: right, wrongKey: wrong }));
if (right !== 'ok' || wrong !== 'refused') process.exit(1);
