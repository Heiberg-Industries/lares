# rc.16.test.3 release notes

**This is a test release, not a finished release.** Do not use it for an installation you depend on. Its record is `releases/2026-12-15-rc.16.test.3.json`. The name deliberately differs from the usual date, `rc.` and number, so that nobody following the install guide picks it by accident.

## What it is built from

The images listed as built below were built from commit `c4f756d08a1754aa34ba6393274b8380ae59c980`, by the publishing run https://github.com/Heiberg-Industries/lares/actions/runs/49548575297, on 2026-12-15.

The previous release is 2026-12-09-rc.16.test.2.

### Images built and images carried over

A carried-over image keeps the digest of the previous release and the commit that release recorded for it. It is never described as built from this release's commit.

| Image | This release | Built from | Why |
|---|---|---|---|
| console | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| keeper | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| egress proxy | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| firewall helper | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| chief-of-staff runtime | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| creative runtime | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |
| sync jobs | built in this run | `c4f756d08a1754aa34ba6393274b8380ae59c980` | the selector itself changed (.github/workflows/tests.yml, services/box/lib/affected-images.ts), so its rules for keeping an image may have changed with it: every image is rebuilt |

The database image, the gateway image (the upstream LiteLLM image) and the proxy in front of the console (Caddy) are not built or scanned by this project. They are pinned in services/box/third-party-images.json, and the dependency check records whether newer ones exist.

In total 7 images were built and 0 carried over.

## Changes since the previous release

Commit titles from 5b5f2b2fc22927610c56d58fe90ba5a10133f7e1 to c4f756d08a1754aa34ba6393274b8380ae59c980, newest first:

- fix: move protobufjs to 7.6.6 and record the rc.16 test.3 dependency and price check (#598)
- feat: a root helper lets the keeper swap the main AI key and change a job's model (#594)
- feat: explicit Not counted choice per job in lares models set (LAR-528) (#597)
- feat: owner-typed prices for any model in lares models set (#593)
- test: give the installer's outside-custody tests a minute (#596)
- test: close three gaps in the checks (kit tools, standing facts, redacted failure log) (#589)
- feat: the built-in gateway serves Anthropic, OpenAI and Mistral, one vendor per job (#592)
- feat: lares models set moves jobs to another model; price table and install help refreshed (#584)
- ci: build and probe the console image on pull requests that change it (#587)
- fix: persona stops saying the mailbox and CRM are connected; owner-key check starts from shared rooms (#590)
- fix: reserve no key-store room for a retired agent's new key (#591)
- test: stop three timing-dependent tests from failing at random (#588)
- docs: ADR-0038 hides deals of a pipeline without its won/lost pair (#585)
- docs: ADR-0034 allows removing only extra vendor keys (#586)
- fix(console): stop the connect save when a shown tool has disappeared (#583)
- fix(keeper): each agent keeps its own connector opening, and the check marker survives a power cut (#582)
- fix: leaving out every picked tool no longer reports success on the connect screen (#581)
- fix: connector cards show waiting and failed states, and Replace key refuses an empty field (#580)
- fix(keeper): connector Save uses the checked address and settles journal failures correctly (#579)
- fix: say a conversation still open is left out of the room-speaker export (#578)
- fix: harden the installer's keeper recreate-pending note (#577)
- feat(console): Home says which agent is stopped or broken and where to fix it (#576)
- fix: name why a source could not be read in the morning and evening messages (#575)
- fix: serialize agent registry writes so a quick send-switch on-off ends correct (#574)
- fix: leave the contacts line out of a shared room for an outsider (#573)
- fix: start-up CRM rename no longer stops agents during an update (#572)
- test: a changed tool text is what a level is stamped from after reconnecting (#571)
- fix(console): tell a non-owner admin that tool levels are not confirmed (#569)
- fix: connections list says Connected only when it is, no Connect for sign-in services (#570)
- fix(rehearsal): say when the test agent cannot use outside tools, and give a working approval question (#568)
- release: record the rc.16.test.2 test release (#567)
- fix(rehearsal): four bugs the first full rehearsal runs found (#566)

## What changed, and what breaks

TO BE WRITTEN BY A PERSON. Replace this paragraph with what changed in plain words, one short paragraph or bullet for each change a person using the release would notice. Then write each breaking change as one sentence in the `breaking` list of the release file, or delete the placeholder line if nothing breaks. The tests refuse to pass while this marker is still in a release file or in these notes.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it was published (the number of the version is in the scan step's output). The published digests were not scanned a second time. High and critical findings of the images built in this run:

| Image | Critical | High |
|---|---|---|
| console | 1 | 8 |
| keeper | 4 | 109 |
| egress proxy | 0 | 0 |
| firewall helper | 1 | 8 |
| chief-of-staff runtime | 2 | 86 |
| creative runtime | 2 | 86 |
| sync jobs | 2 | 86 |

A carried-over image was scanned when it was built, for 2026-12-09-rc.16.test.2; this run did not scan it again, and reuse does not clear it.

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
