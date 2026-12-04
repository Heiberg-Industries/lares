/** HAND-RUN ONLY. The LIVE check of what the console's Readability "Check" button believes:
 * a real Readability worker answers 401 for a wrong key and 400 {"error":"bad json"} for a right key
 * with a deliberately broken body, and fetches no page either way. A fixture only says what we believe
 * the worker does; this says what it does.
 *
 *   READABILITY_URL=https://reader.example.com READABILITY_TOKEN_FILE=/path/to/token \
 *     pnpm -C services/keeper exec tsx tests/live/readability.live.mts
 *
 * Optional: EGRESS_PROXY_URL (the proxy a public address is reached through; leave unset to go direct).
 * Exit 0 only when the right key gives "ok" AND a wrong key gives "refused". Never prints the key. */
import { readFileSync } from 'node:fs';
import { classifyAddress, connectorById } from '../../lib/connectors.js';

const url = process.env.READABILITY_URL, tokenFile = process.env.READABILITY_TOKEN_FILE;
if (!url || !tokenFile) { console.error('Set READABILITY_URL and READABILITY_TOKEN_FILE'); process.exit(2); }
const key = readFileSync(tokenFile, 'utf8').trim();
const connector = connectorById('readability')!;
const target = await classifyAddress(url, async () => undefined);
const base = { address: target.address, kind: target.kind, ...(process.env.EGRESS_PROXY_URL ? { proxyUrl: process.env.EGRESS_PROXY_URL } : {}) };
const right = await connector.check({ ...base, key });
const wrong = await connector.check({ ...base, key: `${key}-wrong` });
console.log(JSON.stringify({ address: target.address, kind: target.kind, rightKey: right, wrongKey: wrong }));
if (right !== 'ok' || wrong !== 'refused') process.exit(1);
