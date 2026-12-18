/**
 * Live probe: how each vendor's current API keys start, which the installer uses to recognise a pasted key
 * (`model_service_of_key_file` in services/box/ops/install.sh: `sk-ant-` Anthropic; `sk-proj-` or `sk-` OpenAI;
 * anything else is asked about, Mistral having no fixed start). Run by hand with a real key for each vendor you can reach.
 * Each key is sent only to its OWN vendor's model-list address, never to another.
 *
 *     PROBE_ANTHROPIC_KEY=… PROBE_OPENAI_KEY=… PROBE_MISTRAL_KEY=… npx tsx packages/agent-kit/tests/live/key-prefixes.live.mts
 *
 * LAST RUN: not run yet.
 */
const vendors = {
  anthropic: { env: "PROBE_ANTHROPIC_KEY", url: "https://api.anthropic.com/v1/models", headers: (k: string) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }), expect: /^sk-ant-/ },
  openai: { env: "PROBE_OPENAI_KEY", url: "https://api.openai.com/v1/models", headers: (k: string) => ({ authorization: `Bearer ${k}` }), expect: /^sk-(proj-)?/ },
  mistral: { env: "PROBE_MISTRAL_KEY", url: "https://api.mistral.ai/v1/models", headers: (k: string) => ({ authorization: `Bearer ${k}` }), expect: /^(?!sk-ant-|sk-proj-)/ },
} as const;

let failed = false, ran = 0;
for (const [name, v] of Object.entries(vendors)) {
  const key = process.env[v.env];
  if (!key) { console.log(`${name}: skipped (${v.env} not set)`); continue; }
  ran++;
  const res = await fetch(v.url, { headers: v.headers(key) });
  const prefixOk = v.expect.test(key);
  console.log(`${name}: key accepted by its own vendor: ${res.ok}; start matches what the installer expects: ${prefixOk}; starts with "${key.slice(0, key.startsWith("sk-proj-") ? 8 : key.startsWith("sk-ant-") ? 7 : 3)}"`);
  if (!res.ok || !prefixOk) failed = true;
}
if (ran === 0 || failed) process.exit(1);
