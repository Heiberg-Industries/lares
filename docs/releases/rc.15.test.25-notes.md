# rc.15.test.25 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-12-02-rc.15.test.25.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `a14b8a5fe84421a6de78e2425bd337534ce97ed8`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/46881360639, on 2026-12-02.

The previous release is 2026-11-30-rc.15.test.24.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |
| keeper | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |
| egress proxy | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |
| firewall helper | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |
| chief-of-staff runtime | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |
| creative runtime | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |
| sync jobs | built in this run | `a14b8a5fe84421a6de78e2425bd337534ce97ed8` | the program that plans a release changed, so how it reads the selector may have changed with it |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built or scanned by this project. They are pinned in services/box/third-party-images.json, and the dependency check records whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from b33f33becf77b9a0e537e1e1b33e8cc580b5d532 to a14b8a5fe84421a6de78e2425bd337534ce97ed8, newest first:

- Pin the database and web-front images in one file; move to Postgres 16.16 and Caddy 2.11.9 (#500)
- docs: add two working rules to AGENTS.md (#494)
- fix: hide draft and link tools from the owner in web chat (#497)
- docs: bring the one-door-layer decision record up to date (#495)
- Record the decision: one chief of staff with helpers is the default (ADR-0032) (#490)
- release: record the rc.15.test.24 test release (#492)

## What changed, and what breaks

- **Newer web front and database images.** Caddy (the proxy in front of the console) moves from 2.11.7 to 2.11.9; 2.11.8 fixed five published advisories, one of them high severity. The database image moves from Postgres 16.15 to 16.16, the same major version.
- **Where those three outside images are pinned.** The database, gateway and Caddy images are now pinned by digest in `services/box/third-party-images.json`. Before this, they were only ever copied from the previous release record.
- **The gateway stays on LiteLLM 1.101.6.** The Lares gateway adapter works with that version only. Moving it is planned for rc.16; the finished rc.15 notes will carry the advisory-by-advisory check.
- **Web chat fix:** the owner is no longer offered the draft-email, change-recipients and open-link tools in web chat, which web chat could not approve. Slack and Telegram are unchanged.
- No database files and no setting changes since test.24. Everything else is as in test.24.

Model prices were last checked on 18 November 2026, the date in the price table. They were compared with the providers' pages again on 30 November 2026 and nothing had changed. After this release, on 8 December 2026, they were compared again and still matched; the date in the price table moved to that day for the next release.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 32 |
| keeper | 4 | 130 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 32 |
| chief-of-staff runtime | 2 | 107 |
| creative runtime | 2 | 107 |
| sync jobs | 2 | 107 |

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

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Add here what a person has tried.
