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

- **Switching an agent on for Notion no longer leaves it stopped.** Switching an agent on or off for Notion, or applying, disconnecting or revoking a Notion key while an agent uses it, stopped the agent and then waited for ever, with nothing in the logs. The keeper now finishes the change. If a restart fails during such a change, the keeper log says which agent, which change and why.
- **New command: `sudo lares notion recover`.** It finishes, or undoes, a Notion key change that was cut off half-way (the Notion page says the change stopped half-way). If the change had not yet reached its last step, it puts the previous key and grants back; if it had, it finishes the change and keeps the new ones. Either way it starts the agents it stopped and prints what it did. With nothing to recover it says so and changes nothing. The install guide describes it under Meetings and Notion.
- **`sudo lares db` works on every install.** The database refused the read-only login on a fresh install. `lares update` now adds that login to the database's access rules after it has switched to the new release, just before it refreshes the agents. The login still only reads. **Updating from an older release takes two runs of the same `sudo lares update --release <name>`:** the first run uses the older release's `lares` command, which does not know this step, and the second run sees the rules are still to be moved, moves them, and then restarts the running agents once more, so a conversation open at that moment is interrupted. If that second run stops while restarting the agents, do not run the update a third time: run `sudo lares agent refresh` instead, because a third run would write a new update record that a later rollback would read wrongly. Until then `sudo lares doctor` fails its "diagnostic login" check.
- **`sudo lares doctor` tries a real sign-in** with the read-only login and fails its "diagnostic login" check if the database refuses it. It says "not tried" when it cannot try: not run as root, another `lares db` open, or no login yet.
- **If an update is cut off** (a power loss or a killed `lares update`), run the same `sudo lares update --release <name>` again before anything else: it finishes the update, and after that rollback, backup and restore work as usual. If the agent refresh at the end of an update fails, the message now says to run the same update again. One known limit: if the cut comes in the instant between the update writing its "not finished" note and switching to the new release, the rerun finishes the server, but a later `lares rollback` would switch back to the previous release without putting its older software back.
- No database files and no setting changes in this release.

Model prices were last checked on 18 November 2026.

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

No image this project builds was carried over: all seven above were built and scanned in this run. The database, gateway and Caddy images reused from the previous record are built by others, and this project's runs do not scan them, neither for this release nor for 2026-11-29-rc.15.test.21.

## What the automated run tested

These jobs of the publishing run finished, in this order of name:

- console / build-push: success
- console / typecheck: success
- keeper-runtime / keeper: success
- keeper-runtime / real-install: success
- keeper-runtime / runtime (chief-of-staff): success (on the second attempt; the first failed while downloading pnpm, "other side closed", and was re-run unchanged)
- keeper-runtime / runtime (creative): success
- keeper-runtime / select: success
- plan: success
- record: success (the job that wrote this file; its result was filled in by hand after the run finished)
- sync-jobs / build-push: success

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Add here what a person has tried.
