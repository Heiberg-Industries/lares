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

TO BE WRITTEN BY A PERSON. Replace this paragraph with what changed in plain words, one short paragraph or bullet for each change a person using the release would notice. Then write each breaking change as one sentence in the `breaking` list of the release file, or delete the placeholder line if nothing breaks. The tests refuse to pass while this marker is still in a release file or in these notes.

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

The automated run does not replace trying the release on a test server: nothing above says that a live conversation, a live approval or an update with a conversation open works. Add here what a person has tried.
