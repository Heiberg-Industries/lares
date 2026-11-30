# rc.15.test.22 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-11-30-rc.15.test.22.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/46419698036, on 2026-11-30.

The previous release is 2026-11-29-rc.15.test.21.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | CHANGELOG.md is inside the build context that services/console/Dockerfile copies whole ("COPY . .") (and 24 more) |
| keeper | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | releases/2026-11-29-rc.15.test.21.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds keeper (that workflow's image proofs read release records) (and 21 more) |
| egress proxy | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | releases/2026-11-29-rc.15.test.21.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds egress-proxy (that workflow's image proofs read release records) |
| firewall helper | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | releases/2026-11-29-rc.15.test.21.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds firewall-helper (that workflow's image proofs read release records) |
| chief-of-staff runtime | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | docs/install.md belongs to the sources of the public docs corpus (.public-docs-bake), which a workflow step writes before the build and services/chief-of-staff/Dockerfile copies (and 16 more) |
| creative runtime | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | docs/install.md belongs to the sources of the public docs corpus (.public-docs-bake), which a workflow step writes before the build and services/creative/Dockerfile copies (and 2 more) |
| sync jobs | built in this run | `e6425d6aef0b68218c0079ae5c90cec02cb6e6eb` | services/box/bin/doctor.ts is copied into the image by services/sync-jobs/Dockerfile ("COPY services/box services/box") (and 13 more) |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built by this project. They are copied unchanged from the 2026-11-29-rc.15.test.21 record; nothing in this run checked whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from 5c56d16e03d9586e886f05ce18f6c35e6979d6ce to e6425d6aef0b68218c0079ae5c90cec02cb6e6eb, newest first:

- Let the read-only database login sign in on every install, and have the doctor try it (#484)
- Make the budget month-change tests pass on the last days of a month (#486)
- fix(keeper): a Notion key change no longer waits for ever on its own lock; sudo lares notion recover (#485)
- release: record the rc.15.test.21 test release (#483)

## What changed, and what breaks

TO BE WRITTEN BY A PERSON. Replace this paragraph with what changed in plain words, one short paragraph or bullet for each change a person using the release would notice. Then write each breaking change as one sentence in the `breaking` list of the release file, or delete the placeholder line if nothing breaks. The tests refuse to pass while this marker is still in a release file or in these notes.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 32 |
| keeper | 3 | 130 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 32 |
| chief-of-staff runtime | 1 | 108 |
| creative runtime | 1 | 108 |
| sync jobs | 1 | 107 |

A carried-over image was scanned when it was built, for 2026-11-29-rc.15.test.21; this run did not scan it again, and reuse does not clear it.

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
