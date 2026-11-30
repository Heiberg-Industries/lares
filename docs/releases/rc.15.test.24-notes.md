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

- **Three security fixes in software we use.** The dependency check before the cut found three published fixes we lacked, in packages reached only through other packages: `effect` 3.22.1 (high, a slow-pattern denial of service), `minimatch` 11.0.9 (moderate, a denial of service; it moves up one major version, and its only user calls it the same way) and `fast-xml-parser` 5.12.1 (low). The audit of the production packages now reports nothing.
- **The one-run update from an older release (new since test.22).** From a release before test.22, one `sudo lares update --release <name>` now also moves the database access rules, so `sudo lares db` works after a single run. If the agent refresh at the end of the update stops because a Notion key change is waiting, it now says so and tells you to run `sudo lares notion recover`, then `sudo lares agent refresh`.
- **Test fix only:** the stalled-mailbox check no longer races the clock. No change for installations.
- No database files and no setting changes since test.22. Everything else is as in test.22.

Model prices were last checked on 18 November 2026, the date in the price table. They were compared with the providers' pages again on 30 November 2026 and nothing had changed.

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

No image this project builds was carried over: all seven above were built and scanned in this run. The database, gateway and Caddy images reused from the previous record are built by others, and this project's runs do not scan them, neither for this release nor for 2026-11-30-rc.15.test.22.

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

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Add here what a person has tried.
