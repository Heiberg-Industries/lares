# rc.15 release notes

rc.15 follows rc.14 (`releases/2026-11-10-rc.14.json`) and is recorded in
`releases/2026-12-02-rc.15.json`. It was tested as rc.15.test.1 to rc.15.test.22, rc.15.test.24 and
rc.15.test.25,
and these notes gather everything since rc.14 in one place. The test-release notes in this folder
give the detail and the order things happened in.

**rc.12 or earlier cannot update to rc.15 in place.** The update refuses such a server before
changing anything (see [What breaks](#what-breaks)).

## What it is built from

rc.15 uses exactly the images of rc.15.test.25, by the same digests. The console, keeper, egress
proxy, firewall helper, both agent images and sync jobs were built from commit
`a14b8a5fe84421a6de78e2425bd337534ce97ed8`, by the publishing run
https://github.com/Heiberg-Industries/lares/actions/runs/46881360639. Changes merged to main after
that commit are not in the images: a rewrite of a few characters in source files with no change in
behaviour, documentation, and release records. The database image, the gateway image and the proxy in
front of the console (Caddy) are not built by this project; they are pinned by digest in
`services/box/third-party-images.json`.

Because the images were built for a test release, the public documentation inside the agent images
identifies itself as `candidate`, not as `2026-12-02-rc.15`. That is the label of the build, not a
different build (see [the public documentation corpus](../public-docs-corpus.md)).

A fresh install applies the database files up to `042_notion_meetings_lookup.sql` in
`services/box/sql/`. There is no file numbered `010`. Since rc.14 six files were added (037 to 042);
each only adds, and none changes an existing row.

## What changed since rc.14

### Added in the last test release (rc.15.test.25)

- **Caddy 2.11.9 and Postgres 16.16.** The proxy in front of the console moves from 2.11.7, whose
  successor 2.11.8 fixed five published advisories (one high). The database image moves from Postgres
  16.15, in the same major version. Both are now pinned in `services/box/third-party-images.json`.
- **Web chat no longer offers the owner the draft-email, change-recipients and open-link tools**,
  which web chat could not approve. Slack and Telegram are unchanged.

### The agent framework

- **The agents run on version 1.0.1 of their framework (`eve`)**, the final 1.0 release, instead of
  the release candidate rc.14 ran on. The framework's own shell, file, web and delegation tools are
  off for every agent. Both agent roles, the agent kit and the console moved together.
- **Slack and Telegram get an answer** on a server set up with the installer: their model calls get
  permission from the keeper, as web chat's already did.
- **A person is told** when a conversation has grown too long, and web chat gives a plain message for
  an ended conversation.
- **A new default model.** A new installation is set to `anthropic/claude-opus-5-5`; an installation
  that already has its settings keeps the model saved there. Only Anthropic models are on the tested
  path.

### Approval cards

- **A card shows the exact change.** A note write shows the note's text, a calendar change shows the
  time, a message shows who it goes to.
- **Email drafts wait for Approve** when the agent's mail setting is "ask first". Before, asking for a
  draft, or changing a draft's recipients, saved the Gmail draft at once with no card. An installation
  that wants drafts without a card sets those two actions to act on their own on the permissions
  board. An agent whose mail setting already lets it act on its own gets no card, as before. An agent
  whose mailbox only writes drafts is no longer offered sending.
- **Slack draws the whole card**, across as many sections as it needs, and keeps Approve, so a long
  note, draft or calendar change can be read and approved there. Only a card too big for one Slack
  message (50 blocks of 3,000 characters) is still cut: it says how many characters are not shown
  and offers Deny only. Every open Slack card has an "Open in console" link to its request, when the
  console address is known.
- **An approval given in Slack or Telegram runs only if its card was shown there in full.** A card
  that was cut, a card with no record and a card written before the update are refused after you
  approve them, with a sentence that says nothing was done; ask again and approve the new request on
  the console's Reviews page. Answers given on that page still run.
- **Who may answer.** An approval is answered by the installation's owner. A card that asks a question
  can be answered by the person it was put to, on Slack and Telegram. A late or second tap on a settled
  card is told "This request is no longer waiting, so this answer was not used."
- **Telegram cards show plain labels** instead of literal asterisks, and an email to several people
  keeps its Approve button. Slack and Telegram say the same thing on a settled card.
- **Drafts never promise what nobody agreed.** A reply draft writes `[confirm: ...]` or asks the owner
  instead of committing to a date, price, scope or delivery.
- **A message typed while a card waits is answered.** The unanswered card is withdrawn, a card you
  already approved still runs, and the agent reads and answers the new message. If it cannot finish,
  the red line says what was and was not done.

### Slack, Telegram and web chat

- **Mention an agent in a Slack channel it was invited to.** It answers only the people it answers in
  a direct message. In a channel it answers from general knowledge and the public Lares pages, and a
  chief of staff can also look up contacts (when connected), deadlines and reminders, read-only. It is
  not given your mail, calendar, notes or what you asked it to remember, and anything that needs your
  approval has to be asked for in a direct message.
- **Private notes from a private Slack message or Telegram chat.** The agent can list, read and search
  the notes of the person who claimed that chat, and can save a new private note after one approval
  card. In a channel or group chat no note tool is offered. Moving and deleting notes stay unavailable
  there.
- **Slack shows the agent as an agent.** The console's Slack manifest turns on Slack's agent view, sets
  always-online, a description, a background colour and up to four suggested prompts.
- **Web chat for a chief of staff** knows today's date, and the agent's owner can list deadlines, add
  one, restart a stopped deadline's reminders, dismiss one (after approving a card) and list
  reminders. The owner can also ask for a calendar event on the chosen mailbox to be created, moved
  or deleted, each after an Approve card.
- **Notes are listed and searched in pages.** The list tool returns at most 200 notes per call with a
  cursor for the next page (it no longer returns a count), and can list one folder. A chief of staff's
  web chat can now search notes. Notes a person may not see no longer affect what a search finds.
- **No false "Google isn't connected".** A slow or failed check at the start of a conversation reads as
  "not checked yet", and the agent checks before saying anything.

### Outside tools

- **Outside tools can be connected on a fresh install.** The installer and `lares update` set up the
  keeper's outside custody by themselves when it is missing. The hosts the outside route may reach
  come from the outside tools saved in agent definitions.
- **Integrations > Outside tools** lists every connected service with its state, its tools and which
  agents use it. "Add custom connector" is one screen: name, address and Automatic or Token. Each
  connector has its own page where the owner or an admin chooses tools, gives agents access with a
  token typed once, renames it, replaces the token or checks that it works. Only the owner can set
  "run without asking" or remove a connector.
- **Lookups run without asking.** Connecting a tool switches its lookups (the tools the server marks
  as read-only) to run without asking, recorded as the owner's decision. The owner can untick any of
  them first. A tool that changes something always asks, unless the owner types its exact name in a
  red "danger zone" section; that switch is logged, the tool carries a red badge, and the permission
  switches itself off when the tool's description changes. It is never used in a shared channel.
- **Several lookups in one message** on the same service are allowed. If the message has read anything
  else from outside, the next lookup asks first on web chat and is refused in words on a chat door.
- **Lookup tools work in a private Slack or Telegram chat** with the person who claimed the door.
- **A token server that also offers a sign-in page** can be connected with Token, and a connector
  recorded as a sign-in server has a "Use a token instead" button.
- **Several connection problems are fixed:** a token connection can be saved on a real install, a
  Notion key pasted in the console saves, a lookup-only agent can be connected, and removing a
  connection frees its name.
- **The installation keeps one directory of the outside servers it knows** (name, address, how the
  server wants you to log in, setup state). It holds no credentials and gives no agent permission.
- **`lares doctor` has a new "Outside tools" line.**

### The console

- **A new look.** One set of colours, type sizes and spacing, in light and dark, with a menu that
  opens from a button on a phone. Features not built yet are greyed and tagged "Coming".
- **A new level between owner and member: admin.** The owner picks Admin or Member for each person on
  the Members page, and an invitation can be made as Admin. An admin can open every shared page except
  Members, Backups and General, and can change deadlines, saved preferences, writing style, meeting
  follow-ups, quiet hours and delivery, alert routing, and where an agent's messages go. An admin can
  see agents but not create, edit or delete them, cannot set up a chat app for one, and cannot answer
  approvals. Switching a tool to "run without asking" stays with the owner.
- **Background work says where it stands:** asked for, waiting to be picked up, running, finished
  (with when), failed (with why) or skipped (with why, and a link to the switch that fixes it). The
  pages follow the work by themselves. This covers writing-style learning, applying and starting an
  agent, outside-tool connections, deadlines, schedules and reviews.
- **The Notion page is simpler.** One sentence says where things stand, then two steps: connect (save
  and check, then start using the key) and which agents may use Notion. Every Notion setting is on
  that page. A key must pass its check before it is used, and a failed switch goes back to the
  previous key by itself. The key check now works on a fresh install.
- **Meetings.** The page at `/meetings` has two parts: where your meeting notes come from (paste the
  link of a Notion meetings database) and the follow-ups, with the last run's outcome.
- **Chat shows the agent's picture**, and the console address (General) reaches creative agents too.

### Members and accounts

- **Add a mail account without typing an address.** Add account, then Connect with Google, opens
  Google's own account chooser. Each account shows a status, and Microsoft is listed on the same page.
- **Several agents on one limit.** One person can run several agents, all counted against their one
  monthly limit; a person can hold at most ten keys.
- **Writing profiles.** Every member can have one writing profile. Nothing reads them yet and the
  console has no page for them. `sudo lares voices map` is a new owner command that links today's
  mailbox voices to members; it prints a report and changes nothing unless `--apply` is given.
  Erasing a person also removes their writing profile and the voice cards linked to them.
- **When the second Google client is missing**, Connect Google says so in plain words and points to
  the install guide section that sets it up.

### Spending and models

- **A refused model call gives its room back at once.** When the model provider answers 401 or 403,
  the call counts as costing nothing straight away, so the room it had set aside in the monthly limit
  is given back instead of being held until the month ends.
- **`sudo lares doctor --test-model` checks the provider key** without a model call, using the
  provider's free model list. It says "The provider key was refused" on a 401.
- **`sudo lares provider-key set --key-file <path>` replaces the installation's provider key.** It
  restarts only the model gateway, so a model call under way at that moment is cut off.

### Installing, updating and checking

- **`lares update` moves running agents onto the new release by itself**, and names the retry command
  only if one fails. After a successful update it keeps the release now running and the one before it,
  removes older Lares images that no container uses, and says how much space it freed.
- **`sudo lares db`** opens a database session that reads non-secret state only (connectors, custody
  history without sealed values, approvals, update and backup history) and cannot change anything.
  `lares doctor` has a new "diagnostic login" check that tries a real sign-in with it.
- **One run is enough to get there from an older release.** From a release before rc.15.test.22, one
  `sudo lares update --release <name>` also moves the database access rules to version 3, after it has
  switched releases, and then restarts the running agents.
- **`sudo lares notion recover`** finishes, or undoes, a Notion key change that was cut off half-way
  (the Notion page says so). If the change had not reached its last step, it puts the previous key and
  grants back; otherwise it finishes the change. Either way it starts the agents it stopped.
  Switching an agent on or off for Notion no longer leaves it stopped.
- **If an update is cut off** (a power loss or a killed `lares update`), run the same
  `sudo lares update --release <name>` again before anything else: it finishes the update, and after
  that rollback, backup and restore work as usual.

### Dependencies

Three published security fixes were pulled in before the cut: `effect`, `minimatch` and
`fast-xml-parser` (see [the dependency version check](#dependency-version-check)). Earlier in the
test releases `next` and `undici` were upgraded for security fixes.

## What breaks

- **No in-place update from rc.12 or earlier.** The update refuses such a server before changing
  anything. The message says that the Compose, credentials or database do not match one installed
  Lares target; it does not say the server is too old. This follows from the code and has not been run
  against a real rc.12 server.
- **The update ends open web-chat conversations**, and so does every later save of a change to a
  running agent. It stops the keeper and the agents while it upgrades their stores; if it fails after
  it has begun upgrading the stores, they stay stopped until the same update is run again.
- **The update refuses** a server where any agent store is neither exactly as rc.14 left it nor already
  at this release, and a database that is not set to UTC.
- **Background model calls on a shared agent are refused.** A model call made outside a conversation
  (a scheduled brief, mail triage, voice embeddings, or a model call a tool makes while someone chats)
  is charged to the installation's owner, so it is allowed only on an agent that owner owns and nobody
  else can use. On any other agent such a call is refused and nothing is sent.
- **A chief of staff's Slack app made earlier needs more permissions.** Add the bot permission
  `im:write` (for messages the agent starts on a schedule) and `app_mentions:read` with the bot event
  `app_mention` (for channel mentions) in Slack, install the app to the workspace again, and invite it
  to any channel where you want to mention it. For the agent view, paste the new manifest from the
  console's Slack setup and reinstall. A creative agent's app does not need `im:write`.
- **Approvals on Slack and Telegram that were open at the moment of the update are refused** after you
  approve them (see Approval cards above). Ask again and approve on Reviews.
- **Email drafts now ask for Approve** when mail is set to ask first.
- **The note list tool returns at most 200 notes per call**, with a cursor, and no longer returns a
  count. An agent's duties or skills that expect one list call to return a whole area see only the
  first page.
- **Web chat no longer reads the `x-lares-member` address header.** Anything other than the shipped
  console that named a member with that header alone now names nobody and can approve nothing.
- **Outside tools are managed only on Integrations > Outside tools, by the owner or an admin; only the
  owner can remove a connection or let its tools run without asking.** The old Connect screen and the
  per-agent outside-connections editor are gone. A connection's old whole-connection "trusted" setting
  no longer exists: an existing connection asks for every call until the owner switches a lookup tool
  on.
- **The console's page addresses changed, and the old ones do not redirect**, so bookmarks stop
  working:

  | Old | New |
  | --- | --- |
  | `/waiting` | `/reviews` |
  | `/voice` | `/writing-style` |
  | `/accounts` | `/your-accounts` |
  | `/integrations/outside` | `/outside-tools` |
  | `/taste` | `/saved-preferences` |
  | `/activity` | `/permission-checks` |
  | `/signals` | `/alerts` |
  | `/signals/rules` | `/alert-routing` |
  | `/signals/catalogue` | `/alert-routing/catalogue` |
  | `/settings` | `/general` |
  | `/proactivity` | `/quiet-hours-and-delivery` |
  | `/backup` | `/backups` |
  | `/membership` | `/your-membership` |

  `/meetings` keeps its address but is now a different page (see above). Unchanged: Overview (`/`),
  `/chat`, `/agents`, `/integrations`, `/deadlines`, `/members`, `/sign-in`, `/invite`, and everything
  under `/api` and `/v1`.
- **Only Anthropic models are on the tested path.** Setting an OpenAI or other model by hand is not,
  and chat will be refused.

## Moving from rc.14

1. Make sure backups are switched on and verified. The update takes a backup first and refuses while
   none is verified.
2. Run `sudo lares update --release 2026-12-02-rc.15` **once**. From rc.14 one run is enough: it moves
   the database access rules to version 3 after switching releases, then restarts the agents.
3. If the Slack apps were made before this release, add the permissions listed under What breaks and
   reinstall them.
4. Run `sudo lares doctor`. Every check should pass, including "Matches the release", "Database
   permissions" and "diagnostic login".

**A server with a stuck Notion change.** If a Notion key change was cut off half-way, run
`sudo lares notion recover` first, then `sudo lares agent refresh` (or the update), then
`sudo lares doctor` and `sudo lares db -c "SELECT 1"`. If the agent refresh at the end of an update
stops because a Notion key change is waiting, the update now says so and tells you to do this.

**The update also restarts the database and the proxy in front of the console**, because their images
changed.

**From a test release.** The same command, `sudo lares update --release 2026-12-02-rc.15`, works from
an rc.15 test release. From rc.15.test.25 the images are the same, so only the release name changes.

## How it was tested

**In CI, in the publishing run for rc.15.test.25** (run 46881360639), these jobs all passed:

- console / build-push
- console / typecheck
- keeper-runtime / keeper
- keeper-runtime / real-install
- keeper-runtime / runtime (chief-of-staff)
- keeper-runtime / runtime (creative)
- keeper-runtime / select
- plan
- record (the job that wrote the record; its result was filled in by hand after the run finished)
- sync-jobs / build-push

The real-install job uses stand-ins for Slack, Telegram, the model provider and the sign-in provider.
The automated run does not replace trying the release on a test server.

**By hand on a test server, as the test notes record it:**

- on 16 November 2026, on rc.15.test.2: an in-place update from rc.15.test.1, after which
  `lares doctor` reported exactly that release with every check passing;
- on the same day, a first real Slack channel mention: the agent answered in the thread, said it was
  in a shared channel with only some tools available, and answered a question about the time
  correctly. A follow-up in the thread without a mention got no answer until the app was mentioned
  again;
- on 16 November 2026, a fake provider key was refused with 401 by Anthropic, OpenAI and an
  OpenAI-compatible provider.

On 2 December 2026 the owner installed rc.15.test.25, these exact images, on a server and reported the
install clean. No further hand test of a conversation or an approval is recorded for it.

**Not tested anywhere yet:**

- an update from rc.14 on a real server (the notes of the early test releases say it was not run);
- an update with a conversation open, including a call that was approved but has not run yet, and with
  an approval card open at the moment of the update;
- a real Slack approval card, drawn across several blocks, with Approve; and a real Telegram card;
- saving a note, and listing and searching private notes, from real Slack and Telegram;
- an email draft asked for on real Slack and Telegram;
- a Slack mention in a private channel, to a creative agent, or to an app brought up to date by hand;
- listing and searching notes on a real area of more than 2,000 notes, with a real model;
- a real, accepted provider key through `lares doctor --test-model`, and a provider answering 403;
- `sudo lares voices map` on a real installation's rows;
- the new console and the admin level on a real server.

## Known limits

- **A cut-off update can leave a rollback that does not restore the older images.** If a power loss or
  a kill comes in the instant between the update's "not finished" note and the release switch, and the
  same update is then rerun, the rerun finishes the server, but a later `lares rollback` switches back
  to the previous release without putting its older images back. If any update is cut off, rerun the
  same update first.
- **Outside tools are not offered in shared channels**, and a tool that changes something always asks
  first, unless the owner switches it on in the danger zone.
- **A card too long for its door cannot be approved there.** On Telegram, and on Slack when a card
  needs more than 50 blocks, the card offers only Deny and points to the console's Reviews page.
- **Notes from Slack and Telegram are for one person in a private chat.** Backlinks, filing and
  deleting notes are not offered there, and a note can only be saved as a new one.
- **A dead provider key is not named in web chat.** The conversation stops with a general sentence.
  `sudo lares doctor --test-model` tells you when the key was refused, and
  `sudo lares provider-key set` replaces it.
- **Setting reminders from web chat is not offered.** Setting or cancelling a reminder, closing a
  deadline and adding a year of statutory deadlines still work on Slack and Telegram.
- **A creative agent is not told today's date.** Only the chief of staff is.
- **No agent uses the writing profiles yet.**
- **Selective import from an older installation can only preview**, and the preview does not include
  the voice tables.
- **Alerts are not set up on a standard install**, and the Alerts pages say so.

## Security scan

Scanner: Trivy, no ignore list, run by CI against each final linux/amd64 image immediately before it
was published. The published digests were not scanned a second time. High and critical findings of the
images built in the rc.15.test.25 run (the same images as rc.15), with the rc.14 counts for comparison:

| Image | Critical | High | rc.14 (critical / high) |
|---|---|---|---|
| console | 1 | 32 | 1 / 34 |
| keeper | 4 | 130 | 3 / 129 |
| egress proxy | 0 | 0 | 0 / 0 |
| firewall helper | 1 | 32 | 1 / 34 |
| chief-of-staff runtime | 2 | 107 | 1 / 103 |
| creative runtime | 2 | 107 | 1 / 103 |
| sync jobs | 2 | 107 | 1 / 103 |

The keeper and the three agent and sync images show one critical finding more than in rc.15.test.24,
two days earlier. The findings were not read or compared one by one. All seven images were built and
scanned in that run. The database, gateway and Caddy images are built by others, and this project's
runs do not scan them.

## Dependency version check

Run on 30 November 2026, with the outside images checked on 1 December and `pnpm audit --prod` run again on 2 December (no known vulnerabilities), from a clean checkout of main (after `pnpm install`), following `docs/release-dependency-check.md`. It changed the three packages below and, later, the Caddy and database images.

**Must update, done before the cut (pull request "Pull in three published security fixes before the rc.15 cut").** The audit of the production packages (`pnpm audit --prod`) listed three packages, each reached only through another package. All three are now pinned by the root overrides, and the audit reports nothing:

| Package | Ours before | Now | Advisory | Severity |
|---|---|---|---|---|
| effect | 3.21.0 | 3.22.1 | GHSA-7589-6fvf-x4pw (a slow-pattern denial of service) | high |
| minimatch | 10.2.5 | 11.0.9 | GHSA-g3hv-75wg-m249 (a denial of service) | moderate |
| fast-xml-parser | 5.11.2 | 5.12.1 | GHSA-474x-hrwr-fgx4 (slow scanning of unterminated tags) | low |

minimatch moves up one major version. Its only user, the queue package under the workflow store, loads it the same way, and the version supports Node 24. The test release built after the change passed its real-install proof.

**Security advisories read for the main packages**, as the check requires (the audit database alone is not enough): eve, ai, @ai-sdk/anthropic, @ai-sdk/openai-compatible, @workflow/world-postgres, react, react-dom, jose, just-bash, openid-client, undici, sharp, @notionhq/client, @microsoft/microsoft-graph-client, googleapis, googleapis-common, commander, lucide-react, radix-ui, tailwind-merge, postcss, vite, next, unpdf and jsdom. Every advisory published since June 2026 for them is fixed in the version we use or earlier: undici 8.12.4 (fixes up to 8.12.2), sharp 0.35.5, postcss 8.5.29, vite 8.3.3, next (current, past 16.4.5). eve, the AI SDK, Workflow, react, jose, just-bash, openid-client and the Notion, Microsoft and Google clients have none.

**May wait**, each with its reason:

| Item | Ours | Latest | Why it waits |
|---|---|---|---|
| eve (patched) | 1.0.1 | 1.6.0 | No published security fix. Eve moves restart every session and need the session and database proofs, and the local patch (`patches/eve.patch`, five files) must be cut again against the new version. Not a side effect of a release cut. |
| ai and the @ai-sdk packages | 7.0.172 / 4.0.104 / 3.0.92 | 7.0.185 / 4.0.112 / 3.0.97 | Same major, no advisory; one vendor, moves as one set after the session proofs. |
| @workflow/world-postgres | 5.2.0 | 5.5.0 | Same, with eve. |
| react, react-dom, jose, undici, sharp, openid-client, just-bash, small tooling | patch or minor behind | newer | Same major, no advisory against ours. |
| @notionhq/client, microsoft-graph-client, googleapis-common, commander, lucide-react, radix-ui | minor behind | newer | No advisory; moved with their own feature work. |
| googleapis | 183.0.0 | 190.0.0 | Generated client; moves with the Google work. |
| jsdom | 30.1.2 | 31.0.1 | Major version, no advisory; test and reading tool only. |
| typescript | 6.0.3 (console) | 7.0.2 | Major version, no advisory; build and typecheck only, not in the images. |
| unpdf | 1.8.1 | 2.2.3 | Major version, no advisory; moves with its own check of PDF reading. |
| @types/node | 24.13.3 | 26.6.11 | Major; follows the Node line in the images (24). |
| @opentelemetry packages | 0.222.0 / 2.11.0 | 0.301.2 / 3.1.1 | Major versions, no advisory; they move together as one set with their own proof. |
| pnpm | 9.15.0 | 12.23.0 | Major; the Dockerfiles and the lockfile are pinned to it. |
| Trivy (scanner) | 0.75.0 | 0.76.2 | Minor; its checksum is pinned and changes with its own review. |

**Base images.** Node 24 (long-term support line) in every Dockerfile, Debian bookworm for the runtime base, Alpine 3.24.2 and Docker CLI 29.9.0 pinned by digest, Postgres 16 (supported to 2028). None is past end of life.

**Patches.** The only patch is eve 1.0.1 (`patches/eve.patch`), unchanged because eve stays on 1.0.1.

**The three outside images.**

| Image | Was | Now | Latest | Decision |
|---|---|---|---|---|
| Caddy | 2.11.7 | 2.11.9 | 2.11.9 | Updated (must update: 2.11.8 fixed five advisories, one high, GHSA-r766-rf9f-588h) |
| pgvector / Postgres | 16.15 | 16.16 | 16.16 | Updated |
| LiteLLM gateway | 1.101.6 | 1.101.6 | 1.111.1 | Waits for rc.16, see below |

**Why the gateway waits.** The Lares gateway adapter refuses to start on any LiteLLM version but 1.101.6
and relies on that version's internal budget and admission hooks. Moving is a re-derivation of the
adapter with its own proof, and LiteLLM migrates the gateway database forward when it starts. The
owner accepted on 1 December 2026 that it waits for rc.16. This is an exception to the rule that a
published security fix ships before the release.

The published advisories that affect 1.101.6, read against how the gateway is run here
(reachable only on the host's loopback address and the internal network; no JWT or SSO sign-in, no
enterprise licence, no Azure model; the adapter forwards a fixed list of routes and refuses any request
field outside a fixed list):

| Advisory | Severity | Fixed in | How it applies here (from reading the code, not an exploit test) |
|---|---|---|---|
| GHSA-w4c7-34wj-hqm8, file read leaks the master key | critical | 1.103.10 | Only with an enterprise licence. Not affected. |
| GHSA-m8fp-3f3g-j5p7, `api_base`/`api_key` in a request adds a shared deployment | high | 1.103.0 | The adapter refuses these fields before LiteLLM sees the request (covered by a test). |
| GHSA-w5h5-479w-p5hx, sign-in as another user through JWT/SSO email | high | 1.111.0 | No JWT or SSO sign-in is configured. |
| GHSA-2rwg-2wh4-7c4f, secret leak through Azure credential fields | high | 1.106.9 | Only with an Azure model; the extra fields are also refused. |
| GHSA-wpm4-hgr2-xjwr, stored fallbacks reach disallowed models | medium | 1.108.0 | Fallbacks are empty in the configuration and the keeper requires empty key router settings. |
| GHSA-4xm2-x5g5-wc8q, keys without a user can read each other's records | medium | 1.106.12 | `/key/info` is forwarded. Model calls require a key with a user and a team; whether any userless key can exist was not checked. |
| GHSA-2364-6whj-g7vx and GHSA-fjxr-j47c-4x2x, spend and tag reads | medium | 1.108.0 | Those routes are not forwarded. |
| GHSA-p377-4hwj-f3fh, bulk password update stored in plain text | medium | 1.104.0 | The route is not forwarded. |

## Model prices

Model prices were last checked on 18 November 2026, the date in the price table. They were compared with
the providers' pages again on 30 November 2026: every price in the suggested table matched and nothing had
changed. After rc.15, on 8 December 2026, they were compared again and still matched; the date in the price
table moved to that day for the next release.

## How it was published

Nothing was published for rc.15 itself. This record names the same digests as rc.15.test.25, whose
images were built and published by run
https://github.com/Heiberg-Industries/lares/actions/runs/46881360639 from commit `a14b8a5`.
