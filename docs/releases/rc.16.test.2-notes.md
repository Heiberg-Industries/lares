# rc.16.test.2 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-12-09-rc.16.test.2.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/48328676980, on 2026-12-09.

The previous release is 2026-12-08-rc.16.test.1.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | CHANGELOG.md is inside the build context that services/console/Dockerfile copies whole ("COPY . .") (and 125 more) |
| keeper | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | packages/agent-kit/package.json is copied into the image by services/keeper/Dockerfile ("COPY packages/ ./packages/") (and 86 more) |
| egress proxy | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | releases/2026-12-08-rc.16.test.1.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds egress-proxy (that workflow's image proofs read release records) |
| firewall helper | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | releases/2026-12-08-rc.16.test.1.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds firewall-helper (that workflow's image proofs read release records) |
| chief-of-staff runtime | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | docs/decisions/0021-releases-and-upgrades.md belongs to the sources of the public docs corpus (.public-docs-bake), which a workflow step writes before the build and services/chief-of-staff/Dockerfile copies (and 46 more) |
| creative runtime | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | docs/decisions/0021-releases-and-upgrades.md belongs to the sources of the public docs corpus (.public-docs-bake), which a workflow step writes before the build and services/creative/Dockerfile copies (and 25 more) |
| sync jobs | built in this run | `5b5f2b2fc22927610c56d58fe90ba5a10133f7e1` | packages/agent-kit/package.json is copied into the image by services/sync-jobs/Dockerfile ("COPY packages/agent-kit packages/agent-kit") (and 30 more) |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built or scanned by this project. They are pinned in services/box/third-party-images.json, and the dependency check records whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from ddb2d5032d277c99ca46dd1326e39ba9c6cbac4e to 5b5f2b2fc22927610c56d58fe90ba5a10133f7e1, newest first:

- docs: keep the test.2 checks out of the release record's way (#565)
- feat(rehearsal): update to a candidate release file that is not on main yet (#564)
- chore: dependency check and price re-check for rc.16 test.2 (#563)
- feat(console): set up an outside server in one pass (#562)
- feat: one refusal list in the kit; outside refusals are logged with their code and told in plain words (#561)
- feat: an update moves every agent or fails, plus a scripted update rehearsal (#559)
- fix: tie a saved outside-tool token to its connection, not the whole agent (#560)
- feat: connect Twenty from the console on the shared connector form (#556)
- feat(notion-sync): keep People pages from a previous CRM and match the new CRM by email (#555)
- release: record the rc.16.test.1 test release (#558)

## What changed, and what breaks

- **Outside tools are set up in one pass.** Adding an outside server in the console now reads its tools, sets each tool's level and saves the token in one step. Level changes on the connector page are drafts until you press **Save levels**; saving takes 10 to 20 seconds while the agent is updated.
- **A saved outside-tool token belongs to its connection**, not to the whole agent. Changing a level, restarting the keeper or updating keeps the tools working.
- **Refusals come in plain words.** When an agent will not run an outside tool (a private answer in a shared room, a change in a shared room, a connection that is not available), it says why in one sentence, and the server log records the reason.
- **An update moves every agent or says which one it did not.** `lares update` restarts each running agent onto the new software and names any agent left on the old one, with the command to finish.
- **Twenty is connected from the console** on the same connector form as the other tools.
- **Notion People pages are kept** when the CRM changes, and matched to the new CRM by email.

Nothing breaks for an installation updating from 2026-12-08-rc.16.test.1. An installation still on rc.15 updates to 2026-12-08-rc.16.test.1 first.

Model prices were last checked on 8 December 2026 (the price re-check for this release, #563).

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 18 |
| keeper | 4 | 113 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 8 |
| chief-of-staff runtime | 2 | 86 |
| creative runtime | 2 | 86 |
| sync jobs | 2 | 86 |

A carried-over image was scanned when it was built, for 2026-12-08-rc.16.test.1; this run did not scan it again, and reuse does not clear it.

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

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Add here what a person has tried.

### Tried on a test server (9 and 10 December 2026)

A scripted update rehearsal on a throwaway server, from 2026-12-08-rc.16.test.1 to this release, with one agent connected to Slack and to one outside server:

- The update finished and restarted the agent on this release; no agent was stopped.
- Connecting an outside server in the console, and connecting a second one, worked.
- A tool's level, changed and saved in the console, was still set after the keeper restarted.
- In Slack, typed by a person: a Public lookup was answered in a channel and in a direct message; a Private lookup was refused in the channel and answered in a fresh direct message.
- Not tried: a second Slack person, and an approval card in web chat.

An update straight from rc.15 to this release stopped an agent whose definition still used the old CRM name (tracked separately). No installation is on that path today.
