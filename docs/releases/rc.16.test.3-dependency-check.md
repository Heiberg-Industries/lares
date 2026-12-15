# rc.16.test.3: checks before the release is cut

The dependency version check and the model price check for rc.16.test.3. The test release workflow writes `rc.16.test.3-notes.md` itself and refuses to run when that file already exists, so these checks are kept here; the pull request that adds the test.3 record copies them into its notes and removes this file.

**One item had to be updated before the release: protobufjs 7.6.5 to 7.6.6. This pull request does it.** Nothing else has to be updated.

Model prices were checked on 15 December 2026 against the providers' own pages (Anthropic, OpenAI, Mistral). Every entry in the price table matched; nothing changed. The `PRICES_CHECKED` line in `services/box/ops/budget-commands.py` still says 8 December 2026 and must be set to "15 December 2026" in the pull request that adds the test.3 release record: `services/box/tests/price-table-fresh.test.ts` requires the newest release's notes to quote that date, so changing it earlier fails the test.2 notes.

## Updated in this pull request: protobufjs

Published 9 December 2026, after the test.2 check. `pnpm audit --prod` now reports two advisories against protobufjs 7.6.5, patched in 7.6.6 (7.6.6 is on npm, tagged `latest-7`):

- GHSA-vr58-973w-rrxh (moderate, CVE-2026-137194): unbounded recursion in `Any.fromObject` conversion.
- GHSA-85hq-9rm8-3w8q (low): malformed protobuf input can be decoded across field and message boundaries.

A third one published the same minute, GHSA-v773-3wx6-qc35 (oversized integer literals), affects only 8.2.0 to 8.7.2, so it does not touch us.

How it gets in: `services/chief-of-staff` depends on `@opentelemetry/sdk-node` 0.222.0, which depends on the gRPC exporters, then `@grpc/grpc-js` 1.14.5, `@grpc/proto-loader` 0.8.1 and protobufjs 7.6.5 (eight paths, all through that one chain; the creative role depends on the same sdk-node version).. The files `services/chief-of-staff/agent/instrumentation/lares.ts` and the creative one build only the HTTP trace exporter (`@opentelemetry/exporter-trace-otlp-http`); no code of ours constructs a gRPC exporter or decodes protobuf by hand. So from reading the code, the vulnerable functions are not called, but the package is in the shipped image and the rule is that a published fix in our version line is updated first. Not tested by an exploit.

**What was done:** the root `package.json` already carried a pnpm override that forced protobufjs to 7.6.5; it now forces 7.6.6 (`"protobufjs@<7.6.6": "7.6.6"`) and the lockfile was regenerated. Only protobufjs lines in the lockfile changed. No patch file is used. After the change `pnpm audit --prod` reports no known vulnerabilities. The chief-of-staff tests (6324 passed) and the creative tests (293 passed) ran without failures, except the 57 files that need Docker, which was not running on the machine that made this change; CI and the image workflow run those.

## Dependency version check

Run on 15 December 2026 against main `67656dcc`. The baseline is [rc.16.test.2-dependency-check.md](rc.16.test.2-dependency-check.md).

| Part | Ours | Latest on 15 December | Decision |
|---|---|---|---|
| protobufjs (inside @grpc/proto-loader, via OpenTelemetry sdk-node) | 7.6.5, now 7.6.6 | 7.6.6 (line 7), 8.8.1 | Updated here, see above |
| undici | 8.14.1; 7.30.5 inside other packages | 8.14.1 / 7.30.5 | Current. The advisories of 4 December stay fixed |
| Squid on Alpine | 7.8 on 3.25.0 | unchanged since test.2 | Current. No Dockerfile changed since test.2 |
| minimatch | 11.0.11 | 11.0.13 | Current against every advisory (latest one fixed in 11.0.10); the newer patch versions wait |
| React, React DOM | 19.3.1 | 19.3.1 | Current |
| LiteLLM gateway | 1.101.6 | 1.113.5 on PyPI | Held to rc.17 by owner decision, see below |
| eve (patched) | 1.0.1 | 1.14.0 | Waits for rc.17, no advisory |
| ai, @ai-sdk/anthropic, @ai-sdk/openai-compatible, @workflow/world-postgres | 7.0.172, 4.0.104, 3.0.92, 5.2.0 | 7.1.5, 4.0.120, 3.0.105, 5.7.0 | Wait, move with eve |
| pnpm (build time only) | 9.15.0 | 12.x | Waits for rc.17, as in test.2: not in any shipped image |
| OpenTelemetry | 0.222.0 / 2.11.0 | 0.302.0 / 3.1.2 | Waits, major version. A bump would also remove the old protobufjs chain, but it is not needed for the fix |
| typescript (console), unpdf, jsdom, googleapis, @types/node | 6.0.3, 1.8.1, 30.1.2, 183, 24 | 7.0.2, 3.1.0, 31.3.0, 191, 26 | Wait, major versions, no advisory |
| next, jose, openid-client, sharp, just-bash | 16.4.6, 6.2.12, 6.8.8, 0.35.5, 3.6.0 | 16.5.1, 6.3.1, 6.9.1, 0.35.6, 3.6.4 | Wait, no advisory against ours |
| @notionhq/client, mammoth, commander, lucide-react, radix-ui, vitest, vite | 5.27.0, 1.13.0, 15.0.0, 1.52.0, 1.7.0, 5.0.3, 8.3.3 | 5.35.2, 1.13.1, 15.1.0, 1.92.0, 1.8.4, 5.1.2, 8.4.4 | Wait, no advisory against ours (the one vite advisory of 1 December affects 8.4.0 pre-releases only) |
| Trivy, Docker CLI | 0.75.0, 29.9.0 | 0.77.0, 29.10.2 | Wait, no advisory against ours |
| Node, Postgres and pgvector, Caddy | 24 (floating tag), 16.16 and 0.8.7, 2.11.9 | same | Current |
| playwright-core, tsx (update rehearsal only, own lockfile in `scripts/rehearsal/browser`) | 1.63.0, 4.23.15 | 1.66.0, 4.23.16 | Waits: installed only on the throwaway test server, not in any image |
| nginx 1.27-alpine (`services/slack-relay`) | 1.27 | newer stable lines exist | Waits: not one of the release's images |

**Since test.2 (9 December):** no dependency version changed on main (`package.json` files, lockfile, Dockerfiles and `patches/` are untouched since `d4269947`). What changed on main is the gateway adapter code in `images/gateway-runtime` (more than one vendor, "Not counted" per job), workflows, and rehearsal scripts. The only new advisory is protobufjs, updated in this pull request.

**Advisories checked:** GitHub's advisory database for each package at the version we ship (undici, next, react, eve, ai, the AI SDK packages, @workflow/world-postgres, minimatch, jose, openid-client, sharp, just-bash, mammoth, @notionhq/client, vite, jsdom, unpdf, googleapis, commander, playwright-core, tsx, protobufjs, LiteLLM, Caddy): nothing against ours except protobufjs and the LiteLLM item below. The newest advisories listed for undici, next, minimatch and the AI SDK were all published before 9 December and are fixed at our versions.

`pnpm audit --prod`: two findings, both protobufjs, before the update; none after it. `pnpm audit` including development packages also lists cross-spawn and glob, reached only through the test-container library used by tests, as in test.2. They do not reach any image and wait.

**Patches:** the only patch is `patches/eve.patch`, unchanged, and eve did not change.

**The held gateway** is the same exception as in test.1 and test.2: GHSA-mr5r-2ffj-28wp (high, Gemini managed-agent routes, published 5 December, affects 1.101.6). The adapter forwards only a fixed list of model and control routes, so it refuses them (from reading code, not an exploit test). The gateway version in the image is unchanged, so the pinned-version check in `lares_gateway.py` still reads 1.101.6.

The prompt-cache live probe is not required: none of eve, the AI SDK, the Anthropic package or the gateway version changed.

## Model price check

Prices were read from the providers' own pages on 15 December 2026.

- **Anthropic** ([pricing page](https://platform.claude.com/docs/en/about-claude/pricing)): every Anthropic entry matches (input, output, cache read, 5-minute cache write). Claude Haiku 5.5 is now on the page with prompt-length pricing, so it stays out of the table on purpose.
- **OpenAI**: the main pricing page now lists only the gpt-6 family, and the old models are not on it. Each of our seven OpenAI entries was therefore read from that model's own page (gpt-5, gpt-5-mini, gpt-5-nano, gpt-5.4-mini, gpt-5.4-nano, gpt-4.1, gpt-4.1-mini, gpt-4o-mini): input, output and cached input all match. Worth knowing: GPT-5 is now described as the previous model, and the fine-tuning copies of gpt-4.1 are marked Deprecated; the price table is not touched by this.
- **Mistral**: Mistral Embed at 0.1 USD per million input tokens matches the model card.
