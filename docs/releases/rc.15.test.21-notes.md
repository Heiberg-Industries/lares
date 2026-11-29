# rc.15.test.21 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-11-29-rc.15.test.21.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `5c56d16e03d9586e886f05ce18f6c35e6979d6ce`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/46260257212, on 2026-11-29.

The previous release is 2026-11-27-rc.15.test.20.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | .github/workflows/keeper-runtime-images.yml is inside the build context that services/console/Dockerfile copies whole ("COPY . .") (and 155 more) |
| keeper | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | .github/workflows/keeper-runtime-images.yml is the workflow that builds keeper (and 146 more) |
| egress proxy | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | .github/workflows/keeper-runtime-images.yml is the workflow that builds egress-proxy (and 1 more) |
| firewall helper | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | .github/workflows/keeper-runtime-images.yml is the workflow that builds firewall-helper (and 1 more) |
| chief-of-staff runtime | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | .github/workflows/keeper-runtime-images.yml is the workflow that builds chief-of-staff-runtime (and 43 more) |
| creative runtime | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | .github/workflows/keeper-runtime-images.yml is the workflow that builds creative-runtime (and 20 more) |
| sync jobs | built in this run | `5c56d16e03d9586e886f05ce18f6c35e6979d6ce` | packages/agent-kit/package.json is in @lares/agent-kit, which @lares/notion-sync depends on (@lares/notion-sync -> @lares/agent-box -> @lares/agent-kit); services/sync-jobs/Dockerfile installs or builds @lares/notion-sync (and 17 more) |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built by this project. They are copied unchanged from the 2026-11-27-rc.15.test.20 record; nothing in this run checked whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from 4ae92750a1b4439531af1c86a8bf07bf3912c5e2 to 5c56d16e03d9586e886f05ce18f6c35e6979d6ce, newest first:

- fix(keeper): the Notion key check can reach Notion; console address and Slack card link (#477)
- feat(console): status markers on Edit agent, Outside tools, Deadlines, Schedules and Reviews (#480)
- Simpler Notion page, and Meeting follow-ups becomes Meetings (#482)
- fix(console): Chat shows the agent's picture, also to a member who may use it (#481)
- fix(console): teal sign-in panel, calm alerts notice, plain list settings (#476)
- fix(voice-learn): one outcome record per agent; no late write after a long wait for a connection (#479)
- feat(console): status markers for background work, first on Writing style (#478)
- release: record the rc.15.test.20 test release (#475)
- docs: the console tour explains owner, admin and member (#474)

## What changed, and what breaks

TO BE WRITTEN BY A PERSON. Replace this paragraph with what changed in plain words, one short paragraph or bullet for each change a person using the release would notice. Then write each breaking change as one sentence in the `breaking` list of the release file, or delete the placeholder line if nothing breaks. The tests refuse to pass while this marker is still in a release file or in these notes.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 38 |
| keeper | 3 | 131 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 33 |
| chief-of-staff runtime | 1 | 109 |
| creative runtime | 1 | 109 |
| sync jobs | 1 | 108 |

A carried-over image was scanned when it was built, for 2026-11-27-rc.15.test.20; this run did not scan it again, and reuse does not clear it.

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
