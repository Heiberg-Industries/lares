# rc.16.test.4 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-12-24-rc.16.test.4.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `55416fcdc73130d57b2be4020a231aca7c33ff5f`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/51577207164, on 2026-12-24.

The previous release is 2026-12-15-rc.16.test.3.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| keeper | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| egress proxy | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| firewall helper | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| chief-of-staff runtime | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| creative runtime | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| sync jobs | built in this run | `55416fcdc73130d57b2be4020a231aca7c33ff5f` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built or scanned by this project. They are pinned in services/box/third-party-images.json, and the dependency check records whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from c4f756d08a1754aa34ba6393274b8380ae59c980 to 55416fcdc73130d57b2be4020a231aca7c33ff5f, newest first:

- fix: lift @opentelemetry/core to 2.12.2 and refresh the model price list (#634)
- fix: check every gateway management request by its exact shape (#633)
- fix: save the model gateway's log before replacing it (#632)
- test: add a hand-run live probe of Google's MCP servers (#631)
- docs: bring the guides up to what the next release does (#629)
- feat: turn the server helper on at install and update (#630)
- fix: keep agents' own AI keys after a model change or budget setup (#628)
- feat(console): choose the model per job from Models and keys (#624)
- fix(deps): lift papaparse and parse5 past denial-of-service flaws (#627)
- feat: move a job to any vendor that has a key, and list Anthropic's models (#626)
- feat(console): plain wording and Simple/Advanced split on the owner's settings pages (#625)
- feat(console): choose the CRM's fields, outreach states and pipelines on the CRM page (#620)
- feat: let the agent draft a problem report as a pre-filled GitHub issue link (#623)
- feat: list the vendors' chat models through the host helper, read-only (#621)
- feat: OpenAI and Mistral keys on the console's shared connector form (#617)
- feat(console): Open alpha marker and one shared sentence (#622)
- fix(deps): bump console next to 16.5.3 to close December advisories (#619)
- feat: store the owner's pipeline field, purposes and won and lost stages (#616)
- feat: change a job's model with typed prices or Not counted through the host helper (#618)
- feat(installer): paste one AI key and recognise which service it is from (#615)
- fix: read the CRM's fields from its objects answer and follow its pages (#614)
- fix(deps): lift cross-spawn, glob, semver and the preview tool's vite past known security flaws (#613)
- ci: pull test database images from our own registry, not Docker Hub (#608)
- fix: check the gateway before the first key write and repair a half-made spending group (#603)
- chore(deps-dev): Bump vite from 8.3.3 to 8.3.7 (#612)
- chore(deps): Bump undici from 7.29.1 to 7.30.5 in /tools/design-preview (#611)
- chore(deps): Bump zod from 4.6.5 to 4.6.7 in /tools/design-preview (#610)
- chore(deps): Bump @vitest/mocker and vitest in /tools/design-preview (#609)
- fix: installer waits for the keeper to answer before saying it is up (#607)
- fix: connector page names the real reason when no agent can be offered (#605)
- fix: lares update cleans old images and checks update room before pulling (#606)
- release: record the rc.16.test.3 test release (#601)
- fix(rehearsal): adopt the test agent on its Access tab and start it before connecting (#602)
- fix: keep Approve on a reminder card whose long message is cut in the title (#604)
- feat: store the owner's CRM field choices and use them in the Twenty adapter (#595)
- test: keep the probe's redaction self-check from printing secrets, and prove it can fail (#599)
- feat: the host helper sets and removes the OpenAI and Mistral keys (#600)

## What changed, and what breaks

- **Choose the model for each job in the console.** Settings, Advanced, Models and keys moves the writer, utility or gate job to another model, from any AI service you have a key for. You can type a price yourself or mark a job "Not counted" there too.
- **OpenAI and Mistral keys in the console,** with a Check button that says whether the key works. The installer takes one pasted AI key and recognises which service it is from.
- **The server helper turns itself on** at install and at update. It was a separate step in test.3.
- **A CRM page.** Choose which fields the agent uses, the outreach states, the pipelines, and which stages mean won and lost.
- **Report a problem.** Say "report this" to the agent. It drafts a public GitHub issue and gives you a link. You read it and send it yourself.
- **Settings in plain words,** split into Simple and Advanced, and an Open alpha marker that opens a page on what to expect.
- **Safer updates.** `lares update` removes images of older releases, checks that there is room before it downloads, and saves the model gateway's log before it replaces the gateway.
- **Agents that pay with their own AI key keep it** after a model change or budget setup. Before, their model calls would fail.
- **The model gateway checks management requests more strictly** and no longer forwards routes Lares never uses.
- **The suggested model prices** gain Claude Opus 5.6 and Claude Sonnet 5.6, and drop four models their vendors have shut down or retired. An installation that already uses one of the four keeps its saved prices.
- **Fixes.** A long reminder keeps its Approve button. The CRM's fields are read correctly. The connector page names the real reason when no agent can be offered.

Two known problems from test.3 are fixed: the installer now checks that the gateway is ready before it writes the first key and repairs a half-made spending group, and an update no longer stops halfway for lack of disk space without saying so first.

Nothing is known to break for an installation updating from 2026-12-15-rc.16.test.3 or 2026-12-09-rc.16.test.2; there is no database change since either. An installation still on rc.15 updates to 2026-12-08-rc.16.test.1 first.

**This one update still needs 20 GiB of free disk.** The update to this release is run by the older release's own command, which has the old rule. The new rule (about 10 GiB, checked before anything changes) applies from the update after this one.

Nobody has tried this release on a server yet. Still to try: an update and a fresh install by the new guides, a restart of the server, a rollback, and a model change followed by a reply.

Model prices were last checked on 23 December 2026: every Anthropic and OpenAI entry and Mistral Embed matched the providers' own pages.

## Dependency version check

Run on 23 December 2026, and the security part again on 24 December after the last fixes. The baseline is the rc.16.test.3 check.

| Part | Ours | Latest on 23 December | Decision |
|---|---|---|---|
| @opentelemetry/core | 2.11.0, now 2.12.2 | 3.2 line | Updated: GHSA-773w-m6cf-ww8g (high), fixed in 2.12.2. We do not set up the affected parts |
| next | 16.5.3 | 16.5.3 | Updated since test.3; the advisories of 15 December are fixed in 16.5.2 |
| vite | 8.3.7 | 8.4 line | Updated since test.3: GHSA-p4f5-76q4-ffq7, fixed in 8.3.7 |
| papaparse, parse5, semver, glob, cross-spawn | 5.7.2, 8.1.1, 7.8.6, 14.0.6, 7.1.1 | - | Updated since test.3 for published security fixes |
| protobufjs, undici, Caddy | 7.6.6; 8.14.1 and 7.30.5; 2.11.9 | same lines | Current |
| LiteLLM gateway | 1.101.6 | newer lines | Held to rc.17 by owner decision, as in test.3. The newer lines contain security fixes; the filter in front of it forwards only a fixed list of requests |
| eve (patched), ai, @ai-sdk/anthropic, @ai-sdk/openai-compatible, @workflow/world-postgres | 1.0.1, 7.0.172, 4.0.104, 3.0.92, 5.2.0 | 1.25.0, 7.1.18, 4.0.127, 3.0.111, 5.9.0 | Wait for rc.17 and move together. No advisory against ours (GHSA-jhmh-wq24-gp3p affects eve 0.7.0 to 0.82 only) |
| OpenTelemetry major | 0.222 / 2.x | 0.303 / 3.2 | Waits, major version |
| typescript, unpdf, jsdom, googleapis, @types/node | 6, 1, 30, 183, 24 | 7, 3, 31, 191, 26 | Wait, major versions, no advisory against ours |
| jose, openid-client, sharp, just-bash, mammoth, @notionhq/client, lucide-react, radix-ui, vitest, tsx, Trivy | as in test.3 | newer minor versions | Wait, no advisory against ours |

`pnpm audit`, with and without development packages: no known vulnerabilities. GitHub lists no open alerts for this repository.

**Patches:** the only patch is `patches/eve.patch`. It is unchanged, and eve did not change.

The prompt-cache live probe is not required: none of eve, the AI SDK, the Anthropic package or the gateway version changed.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 11 |
| keeper | 3 | 129 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 11 |
| chief-of-staff runtime | 1 | 94 |
| creative runtime | 1 | 94 |
| sync jobs | 1 | 94 |

A carried-over image was scanned when it was built, for 2026-12-15-rc.16.test.3; this run did not scan it again, and reuse does not clear it.

## What the automated run tested

These jobs of the publishing run finished, in this order of name:

- console / build-push: success
- console / typecheck: success
- keeper-runtime / keeper: success
- keeper-runtime / real-install: success
- keeper-runtime / runtime (chief-of-staff): success
- keeper-runtime / runtime (creative): success
- keeper-runtime / select: success
- plan: success
- record: 
- sync-jobs / build-push: success

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Nobody has tried this release on a server yet.
