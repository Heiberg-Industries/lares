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

- **Background work says where it stands.** Pages that start or depend on work done in the background now show one of: asked for, waiting to be picked up, running, finished (with when), failed (with why) or skipped (with why, and a link to the switch that fixes it). They follow the work by themselves, so no page asks you to reload any more.
  - **Writing style:** "Re-learn from Sent mail" shows its progress, and says so when Voice Learn is switched off for the agent, no mailbox is chosen, or no model for comparing texts is set. The button now shows real runs; it used to read the wrong record.
  - **Edit agent:** Apply and Start follow the restart until the agent answers, or say why it failed.
  - **Outside tools:** "Connected" now means the agent has applied the connection, not only that one was chosen for it.
  - **Deadlines:** "No unresolved candidates" is told apart from "the mail scanner has not run, is switched off or has no mailbox".
  - **Agent page, Schedules tab:** each schedule that is on shows its last run and why.
  - **Reviews:** an approval that is not confirmed yet keeps checking by itself.
  - **Backups:** unchanged.
- **The Notion page is simpler.** One sentence at the top says where things stand. Two steps follow: Connect (one field, "Save and check", then "Start using this key"), and which agents may use Notion (one switch each, moved out of the Clipping card). Clipping and People sync sit below, each with its status. Document sync, Notion proposals and Frozen show only when there is something in them. The words Activation, Rollback, Replacement and Discard are gone. The safety rules are unchanged: a key must pass its check before it is used, and a failed switch goes back to the previous key by itself.
- **Meeting follow-ups is now Meetings, at `/meetings`.** The old address `/meeting-follow-ups` is gone and does not redirect. The page has two parts: where your meeting notes come from (paste the link of a Notion meetings database; this moved here from the Notion page), and the follow-ups, now with the last run's outcome.
- **The Notion key check works on a fresh install.** It used to always say "unavailable", because the outbound proxy refused the keeper's own request to Notion.
- **The console address** (General) reaches creative agents too, and defaults to `https://<your domain>` when none is saved.
- **Every open Slack approval card has an "Open in console" link** to its request on Reviews, when the console address is known.
- **Chat shows the agent's picture** instead of the Lares mark, for the owner, admins and members who may use that agent.
- **Smaller fixes:** a teal sign-in panel; Alerts and Alert routing say calmly that alerts are not set up on a standard install; brand and domain lists show one entry per line, and CRM tracks are shown in full to someone who cannot edit them.
- **Two database files:** `041_schedule_run.sql` (where background work records its outcome) and `042_notion_meetings_lookup.sql` (lets the Meetings page ask the agent to look up a meetings database). `lares update` applies both. No setting changes.

Model prices were last checked on 18 November 2026.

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

No image this project builds was carried over: all seven above were built and scanned in this run. The database, gateway and Caddy images reused from the previous record are built by others, and this project's runs do not scan them, neither for this release nor for 2026-11-27-rc.15.test.20.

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
