# rc.15.test.24 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-11-30-rc.15.test.24.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `b33f33becf77b9a0e537e1e1b33e8cc580b5d532`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/46483915681, on 2026-11-30.

The previous release is 2026-11-30-rc.15.test.22.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | docs/releases/rc.15.test.22-notes.md is inside the build context that services/console/Dockerfile copies whole ("COPY . .") (and 7 more) |
| keeper | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | package.json is copied into the image by services/keeper/Dockerfile ("COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./") (and 6 more) |
| egress proxy | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | releases/2026-11-30-rc.15.test.22.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds egress-proxy (that workflow's image proofs read release records) |
| firewall helper | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | releases/2026-11-30-rc.15.test.22.json is named as an input by .github/workflows/keeper-runtime-images.yml, which builds firewall-helper (that workflow's image proofs read release records) |
| chief-of-staff runtime | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | docs/releases/rc.15.test.22-notes.md belongs to the sources of the public docs corpus (.public-docs-bake), which a workflow step writes before the build and services/chief-of-staff/Dockerfile copies (and 7 more) |
| creative runtime | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | docs/releases/rc.15.test.22-notes.md belongs to the sources of the public docs corpus (.public-docs-bake), which a workflow step writes before the build and services/creative/Dockerfile copies (and 3 more) |
| sync jobs | built in this run | `b33f33becf77b9a0e537e1e1b33e8cc580b5d532` | package.json is copied into the image by services/sync-jobs/Dockerfile ("COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./") (and 4 more) |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built by this project. They are copied unchanged from the 2026-11-30-rc.15.test.22 record; nothing in this run checked whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from e6425d6aef0b68218c0079ae5c90cec02cb6e6eb to b33f33becf77b9a0e537e1e1b33e8cc580b5d532, newest first:

- Pull in three published security fixes before the rc.15 cut (#491)
- Make the stalled mailbox check test stop racing the clock (#489)
- Move the database access rules when an older release runs the update (#488)
- release: record the rc.15.test.22 test release (#487)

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
| chief-of-staff runtime | 1 | 107 |
| creative runtime | 1 | 107 |
| sync jobs | 1 | 107 |

A carried-over image was scanned when it was built, for 2026-11-30-rc.15.test.22; this run did not scan it again, and reuse does not clear it.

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
