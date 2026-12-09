# rc.16.test.2: checks before the release is cut

The dependency version check and the model price check for rc.16.test.2. The test release workflow writes `rc.16.test.2-notes.md` itself and refuses to run when that file already exists, so these checks are kept here; the pull request that adds the test.2 record copies them into its notes and removes this file.

Model prices were last checked on 9 December 2026. All matched the providers' public pages (Anthropic, OpenAI, Mistral); nothing changed. The `PRICES_CHECKED` line in `services/box/ops/budget-commands.py` still says 8 December 2026 and must be set to "9 December 2026" in the pull request that adds the test.2 release record: `services/box/tests/price-table-fresh.test.ts` requires the newest release's notes to quote that date, so changing it earlier fails the test.1 notes.

## Dependency version check

Run on 9 December 2026 against main `d4269947`. The baseline is the table in [rc.16.test.1-notes.md](rc.16.test.1-notes.md). Nothing had to be updated before the release.

| Part | Ours | Latest on 9 December | Decision |
|---|---|---|---|
| undici | 8.14.1; 7.30.5 inside other packages | 8.14.1 / 7.30.5 | Current. The 14 advisories of 4 December are fixed in both |
| Squid on Alpine | 7.8 on 3.25.0 | 7.8 (30 October), Alpine unchanged | Current |
| minimatch | 11.0.11 | 11.0.11 | Current |
| React, React DOM | 19.3.1 | 19.3.1 | Current |
| LiteLLM gateway | 1.101.6 | 1.113.0 (long-term line 1.108.28) | Held to rc.17 by owner decision, see below |
| eve (patched) | 1.0.1 | 1.10.0 | Waits for rc.17, no advisory |
| ai, @ai-sdk/anthropic, @ai-sdk/openai-compatible, @workflow/world-postgres | 7.0.172, 4.0.104, 3.0.92, 5.2.0 | 7.1.3, 4.0.118, 3.0.102, 5.6.1 | Wait, move with eve |
| pnpm (build time only) | 9.15.0 | 12.x | Waits for rc.17, as in test.1: not in any shipped image |
| OpenTelemetry | 0.222.0 / 2.11.0 | 0.302.0 / 3.1.2 | Waits, major version, no advisory |
| typescript (console), unpdf, jsdom, googleapis, @types/node | 6.0.3, 1.8.1, 30.1.2, 183, 24 | 7.0.2, 3.0.0, 31.0.1, 191, 26 | Wait, major versions, no advisory |
| next, jose, openid-client, sharp, just-bash | 16.4.6, 6.2.12, 6.8.8, 0.35.5, 3.6.0 | 16.5.1, 6.3.1, 6.9.1, 0.35.6, 3.6.2 | Wait, no advisory against ours |
| @notionhq/client, mammoth, commander, lucide-react, radix-ui, vitest, vite | 5.27.0, 1.13.0, 15.0.0, 1.52.0, 1.7.0, 5.0.3, 8.3.3 | 5.34.0, 1.13.1, 15.1.0, 1.89.0, 1.8.4, 5.1.2, 8.4.2 | Wait, no advisory against ours |
| Trivy, Docker CLI | 0.75.0, 29.9.0 | 0.77.0, 29.10.1 | Wait, no advisory against ours |
| Node, Postgres and pgvector, Caddy | 24 (floating tag), 16.16 and 0.8.7, 2.11.9 | same | Current |
| playwright-core, tsx (update rehearsal only, own lockfile in `scripts/rehearsal/browser`) | 1.63.0, 4.23.15 | 1.65.2, 4.23.15 | Waits: installed only on the throwaway test server, not in any image; `pnpm audit` on its lockfile finds nothing |
| nginx 1.27-alpine (`services/slack-relay`) | 1.27 | newer stable lines exist | Waits: not one of the release's images; not looked at in test.1 either |

**New since test.1 (8 December):** the undici, Squid, minimatch and React fixes are all still in place and nothing newer was published against them. The repository advisories for next, the AI SDK and eve show nothing published since 4 December. The additions since test.1 (the rehearsal browser package) have no advisory.

**Advisories checked:** GitHub's advisory database for each package at the version we ship (undici, next, react, react-dom, eve, ai, the AI SDK packages, @workflow/world-postgres, minimatch, jose, openid-client, sharp, just-bash, mammoth, @notionhq/client, postcss, vite, jsdom, unpdf, googleapis, commander, playwright-core, tsx, LiteLLM at 1.101.6 and 1.108.27, Caddy 2.11.9): none lists an advisory against ours, except the pnpm build tool (not shipped, see above) and the LiteLLM item below. The repositories' own security advisories for undici, next, the AI SDK and LiteLLM were read for anything published after 4 December: only the LiteLLM one.

`pnpm audit --prod`: no known vulnerabilities. `pnpm audit` including development packages lists cross-spawn and glob (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f, GHSA-3g3m-2fjr-6pw4, GHSA-c6wh-w8c3-cv3g and others), all reached only through the test-container library used by tests, and the cross-spawn ones are Windows-only. They do not reach any image. They wait.

**Patches:** the only patch is `patches/eve.patch`, unchanged, and eve did not change.

**The held gateway** is the same exception as in test.1: GHSA-mr5r-2ffj-28wp (high, Gemini managed-agent routes, published 5 December, affects 1.101.6). The adapter forwards only three model routes and a fixed list of control routes, so it refuses them (from reading code, not an exploit test). The advisories listed in [rc.15-notes.md](rc.15-notes.md) still apply as written there. LiteLLM 1.113.0 and 1.108.28 were published on 8 December.

The prompt-cache live probe is not required: none of eve, the AI SDK, the Anthropic package or the gateway changed.
