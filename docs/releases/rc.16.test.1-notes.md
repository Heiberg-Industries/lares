# rc.16.test.1 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-12-08-rc.16.test.1.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/48030647799, on 2026-12-08.

The previous release is 2026-12-02-rc.15.test.25.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| keeper | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| egress proxy | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| firewall helper | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| chief-of-staff runtime | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| creative runtime | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| sync jobs | built in this run | `ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built or scanned by this project. They are pinned in services/box/third-party-images.json, and the dependency check records whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from a14b8a5fe84421a6de78e2425bd337534ce97ed8 to ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e, newest first:

- chore: security updates and documentation for rc.16 (#557)
- feat(console): owner level menu for outside tools, ADR-0037 amended to confirm at connect (#550)
- feat: let others ask in a shared Slack room, paid by the owner (#549)
- feat: door conversations follow a model change at their next turn (#554)
- feat: rewrite stored CRM names to crm (data change) (#548)
- feat: say plainly that no CRM is connected and stop offering CRM tools (#553)
- feat: name the CRM by its role (crm_* tools, capability crm, any CRM home gated alike) (#551)
- feat: save the agent's log and let a reply finish before a settings restart (#552)
- ci: run the image and install check on risky pull requests as part of CI passed (#547)
- feat(keeper): carry old "run without asking" choices over as Private lookups (#546)
- feat: connect Karakeep from the console on the shared connector form (#543)
- feat: rooms as places for outside tools (#545)
- feat: give the keeper its own check address, independent of outside custody (#544)
- feat: one Connections list with Connect on each row (#542)
- docs: add a connect optional services section to the install guide (#541)
- feat: one list of supported languages across briefs, drafts, writing style and the agent form (#540)
- feat: three levels for outside tools and one placement rule (#536)
- feat: warn before Save only when the save will end open web chats (#539)
- feat: connect Readability from the console with a shared connector form (#515)
- fix: leave keeper.json in place when an update renders it unchanged (#531)
- feat: keep open web chats through an edit to only how the agent talks (#534)
- feat: let the owner switch on sending email and invites for an agent (#533)
- docs: ADR-0034 finishes a half-completed key switch-off before replacing keys (#538)
- docs: ADR-0034 recovers a model change interrupted by a crash (#537)
- docs: add ADR-0034, the owner chooses the model per job (#511)
- docs: ADR-0038, the CRM connector supplies pipelines and contacts (#504)
- docs: ADR-0037 lets Private lookup results chain on the same connection (#535)
- docs: ADR-0037 outside tools in channels, at three levels (#523)
- test: cover the test-brief button and tidy test and probe plumbing (#530)
- feat: move every spending key onto a new model set after a job's model changes (#512)
- fix: read the agent's badge from the agents list in the full-install check (#528)
- feat: console settings pages for Profile, General, Business data and CRM, and Account (#532)
- docs: ADR-0036, web chats survive an edit that only changes how the agent talks (#505)
- fix(console): clearer test-brief and delivery-grid wording (#529)
- docs: ADR-0039 people across sources, live lookup plus confirmed links (#526)
- fix: let one person run several agents, and say why Create is off at the agent limit (#522)
- fix: restore and doctor check the agent stores' permissions, and a repair re-proves ownership (#525)
- fix: tell a second allowed person that only the owner can answer an approval card (#527)
- fix: tell the owner when a brief is not sent, catch up a missed minute, check quiet hours on door save (#524)
- fix: Notion page no longer shows an old failure or a false "does not know" (#517)
- fix: read the database image from the pins file in the import-preview guard (#520)
- fix: keep the answered mark across a crash on Slack and Telegram (#519)
- ci: docs-only fast lane, split box and keeper tests, report retried tests (#518)
- feat: console Home with the agent, a message box, reviews, alerts and coming-soon tiles (#514)
- feat: plain-words language line and one-time notices in the first chat (#513)
- feat: Models and keys page with the AI service, agent keys and agent limit (#510)
- fix: tell the agent which chat doors it really has, and ask Slack for file permissions (#516)
- fix(keeper): plan and apply a reseal inside one definition lock (#521)
- fix: switch off an agent's spending keys when the agent is deleted (#498)
- fix: say plainly when an update is refused because the server is too old (#508)
- refactor: put Twenty behind a CRM contract in its own package (#509)
- docs: add ADR-0033, one console form for connector keys and addresses (#503)
- release: record rc.15 (#493)
- feat: a short main menu and Settings as a page of its own (#496)
- fix: say busy, not unknown, when a re-run finds the spending-key store busy (#499)
- docs: how to trace agents with Langfuse (#502)
- release: record the rc.15.test.25 test release (#501)
- chore: write null separators as escapes so GitHub shows source as text (#507)
- docs: send conduct reports to the project address and link the code of conduct (#506)

## What changed, and what breaks

What rc.16 changes, and what to do when moving from rc.15, is written in [rc.16-notes.md](rc.16-notes.md). This test release is built from the commit those notes describe. In short:

- **Outside tools have three levels** (Public lookup, Private lookup, Changes something). Public lookups work in Slack channels. A tool that needs approval is approved in web chat only and is not offered in Slack or Telegram chats.
- **Other people in a shared Slack channel can ask a chief of staff**, and the owner pays. The switch is per channel, on by default.
- **Sending e-mail and calendar invites** can be switched on per agent, with an approval card every time.
- **New console:** a Home page, rearranged settings pages and one Connections list. Readability and Karakeep can be connected there.
- **CRM names are neutral** (`crm_*`). A CRM cannot be connected from the console in this release.
- **Database files 043 to 047** are applied by the update.
- **Security updates**, listed in the dependency version check below.

The breaking changes are the lines in the release file's `breaking` list.

Model prices were last checked on 8 December 2026. All matched.

## Dependency version check

Run on 8 December 2026 against main `081d7b9d`; the updates it asked for are in `ddb2d503`, the commit these images were built from.

| Part | Ours in this release | Latest on 8 December | Decision |
|---|---|---|---|
| undici | 8.14.1; 7.30.5 inside other packages | 8.14.1 / 7.30.5 | Updated: 14 advisories published 4 December, several high |
| Squid on Alpine | 7.8 on 3.25.0 | 7.8 on 3.25.0 | Updated: GHSA-9vhr-vcrv-x837, GHSA-j9pf-q9f6-v44c, GHSA-vh99-xw7j-fx5c |
| minimatch | 11.0.11 | 11.0.11 | Updated: GHSA-3924-r96c-gp9w |
| React, React DOM | 19.3.1 | 19.3.1 | Updated, goes with the fix for GHSA-xqc2-xf4c-x3h3 |
| LiteLLM gateway | 1.101.6 | 1.112.3 (long-term line 1.108.27) | Held to rc.17 by owner decision, see below |
| eve (patched) | 1.0.1 | 1.10.0 | Waits for rc.17, no advisory |
| ai, @ai-sdk/anthropic, @ai-sdk/openai-compatible, @workflow/world-postgres | 7.0.172, 4.0.104, 3.0.92, 5.2.0 | 7.1.1, 4.0.115, 3.0.100, 5.5.3 | Wait, move with eve |
| pnpm (build time only) | 9.15.0 | 12.26.0 | Waits for rc.17: high advisories fixed only from 10.34.5; removed from shipped images |
| OpenTelemetry | 0.222.0 / 2.11.0 | 0.302.0 / 3.1.2 | Waits, major version, no advisory |
| typescript (console), unpdf, jsdom, googleapis, @types/node | 6.0.3, 1.8.1, 30.1.2, 183, 24 | 7.0.2, 3.0.0, 31.0.1, 191, 26 | Wait, major versions, no advisory; @types/node follows Node 24 |
| next, jose, openid-client, sharp, just-bash | 16.4.6, 6.2.12, 6.8.8, 0.35.5, 3.6.0 | 16.5.1, 6.3.0, 6.9.1, 0.35.6, 3.6.2 | Wait, no advisory against ours |
| Trivy, Docker CLI | 0.75.0, 29.9.0 | 0.77.0, 29.10.1 | Wait, no advisory against ours |
| Node, Postgres and pgvector, Caddy | 24 (floating tag), 16.16 and 0.8.7, 2.11.9 | same | Current |

Other small steps without an advisory are listed in [rc.16-notes.md](rc.16-notes.md). `pnpm audit --prod` after the updates: no known vulnerabilities. The only patch is `patches/eve.patch`, unchanged.

**The held gateway** is an exception to the rule that a published security fix ships first. New since rc.15: GHSA-mr5r-2ffj-28wp (high, Gemini managed-agent routes, affects 1.101.6). The adapter forwards only three model routes and a fixed list of control routes, so it refuses them (from reading code, not an exploit test). The advisories listed in [rc.15-notes.md](rc.15-notes.md) still apply as written there.

The prompt-cache live probe was not required: none of eve, the AI SDK, the Anthropic package or the gateway changed.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 16 |
| keeper | 4 | 121 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 16 |
| chief-of-staff runtime | 2 | 94 |
| creative runtime | 2 | 94 |
| sync jobs | 2 | 94 |

No image this project builds was carried over: all seven above were built and scanned in this run. The database, gateway and Caddy images are built by others, and this project's runs do not scan them.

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
- record: success (the job that wrote this file; its result was filled in by hand after the run finished)
- sync-jobs / build-push: success

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Nothing has been tried by a person when this is written.
