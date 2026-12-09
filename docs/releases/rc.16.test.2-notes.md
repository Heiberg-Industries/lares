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

TO BE WRITTEN BY A PERSON. Replace this paragraph with what changed in plain words, one short paragraph or bullet for each change a person using the release would notice. Then write each breaking change as one sentence in the `breaking` list of the release file, or delete the placeholder line if nothing breaks. The tests refuse to pass while this marker is still in a release file or in these notes.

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
