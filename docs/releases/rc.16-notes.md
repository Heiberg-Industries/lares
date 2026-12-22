# rc.16 release notes

**rc.16 is not yet cut or built.** There is no release record in `releases/` for it, no images and no
test release built from this state, and nothing here has been tried on a server. These notes describe
what is on main for rc.16 and follow rc.15 (`releases/2026-12-02-rc.15.json`).

**rc.12 or earlier cannot update in place**, as for rc.15.

## What changed since rc.15

### Can surprise you or needs action

- **Other people in a shared Slack channel can now ask a chief of staff.** Once you have mentioned it
  in a channel, anyone there can ask it by mentioning it, and **you pay**. Each channel has the switch
  **Others may ask here** under Settings, Connections, Slack, **on by default**. They get general
  knowledge, the public Lares pages, public transport and Public lookups, and nothing of yours.
- **A small root helper on the server is turned on by the install and by `lares update`.** The console
  needs it to list the vendors' models, change a job's model and save an OpenAI or Mistral key.
  `sudo lares doctor` says whether it is on; "The server helper" in the install guide says what to do
  if it is not.
- **Outside tools have three levels:** Public lookup, Private lookup and Changes something. The old
  "run without asking" switch for lookups is gone. An earlier choice is carried over as a Private
  lookup when the tool's description is unchanged; otherwise the tool asks again. You confirm levels
  when giving access and change them on the connector page.
- **The CRM tools are now named `crm_*`**, the two opportunity tools are replaced by the track tools,
  and with no CRM connected the tools are not offered.
- **Slack apps made earlier need `files:read` and `files:write`.**
- **Security updates:** see the dependency version check below.

- **Going back to rc.15 after updating is not supported.** rc.15 rejects the new agent definition form
  (the three outside-tool levels), so an agent started on rc.15 from an rc.16 definition will not run.
  The backup taken before the update is the way back.
- **An update now says when an agent is left behind.** `lares update` and `lares agent refresh` name
  every agent that was not moved to the new release (a definition that is not valid, an agent that is
  stopped, one the keeper refused) and why. The update ends with an error until each one runs the new
  release, and prints the one command to finish: `sudo lares agent refresh`.

### New

- You can let an agent **send e-mail and calendar invites**, off until you switch it on, with an
  approval card every time.
- A new **Home** page: a message box for your agent, what is waiting for you, and alerts.
- New or rearranged settings pages: Models and keys (agent keys and the agent limit), Business data
  and CRM (owner only), General, Account and Profile.
- One **Connections** list with Connect on each row and **Add a custom connection**.
- Connect **Readability**, **Karakeep** and a CRM (**Twenty**) from the console. Karakeep and the CRM
  are not on the tested path.
- Public lookups work in Slack channels.
- **Three AI services.** The built-in gateway serves Anthropic, OpenAI and Mistral. Save an OpenAI or
  Mistral key under Settings, Connections, then move the Writer, Utility or Gate job to one of its
  models on **Models and keys**, or with `sudo lares models set`. The Brain job stays on the
  installation's main AI key. Lares has not marked any model as tested for a job yet.
- **Prices for models Lares does not know.** You type the price per million tokens, or choose not to
  count a job's spending; an uncounted job has no spending limit.
- `sudo lares budget replace-keys` moves spending keys onto a changed model set.
- The installer asks for one AI key and recognises which service it is from. In this release it goes
  on only with an Anthropic key.
- On the CRM's page, **Fields and pipelines** says which of the CRM's fields Lares reads and writes,
  how outreach states map, and what each pipeline is for.
- Say "report this" to an agent and it drafts a public GitHub issue with a pre-filled link. You
  submit it yourself; nothing is sent.
- An **Open alpha** badge in the console says who Lares is for and how to report a problem.
- Briefs, drafts, writing style and the agent form share one list of languages: English, Norwegian,
  Swedish, Danish, Finnish, German, French and Spanish.

### Behaves differently

- The owner's settings pages use plainer words. **Quiet hours and delivery** shows do not disturb,
  quiet hours and the briefs first; the rest is under **Advanced**. The Mac helper setup on
  **Account** is hidden until the helper can be installed.
- `lares update` checks there is room before it downloads, and clears old images afterwards.
- If you change CRM, Notion People pages from the old one are kept and marked **(previous CRM)**. A
  person in the new CRM with the same email takes the page over instead of getting a second one.
- An edit to only how an agent talks keeps its open web chats and waiting cards, and the page says
  which will happen before you save.
- A restart caused by a settings change saves the agent's log and waits up to two minutes for a reply
  to finish.
- Slack, Telegram and scheduled conversations use a changed model from their next turn.
- One person can run several agents on one monthly limit, and the page says why Create is off at the
  agent limit.
- The agent is told which chat doors you really have.
- The first chat says "Set language to ..." in plain words and shows the "created" and backup notices
  once.

### Fixed

- Deleting an agent switches off its spending keys, so the person can start another.
- A brief that cannot be sent is explained once; a missed minute is caught up within 30 minutes;
  switching a chat door on checks quiet hours.
- The "answered" mark survives a crash on Slack and Telegram.
- Someone else who taps an approval card is told only the owner can answer it.
- The Notion page no longer shows an old failure or a false "does not know".
- Wording of the test brief and of "(switched off)" in the delivery grid.
- An update that leaves the keeper's settings unchanged no longer makes `lares doctor` fail "Matches
  the release".
- Restore and `lares doctor` check each agent store's permissions.
- A server too old to update gets a plain refusal.
- Firewall and proxy rules no longer miss an agent changed while they were being rebuilt.
- The keeper can check Notion and connector addresses without outside custody.

## What breaks

- **CRM names.** There are no aliases. Definitions are rewritten when the keeper starts, stored names
  are rewritten by database file 047, and CRM approval cards still waiting at the update expire.
- **CRM setting names.** `TWENTY_BASE_URL`, `TWENTY_KEY_FILE` and `TWENTY_KEY` are now `CRM_BASE_URL`,
  `CRM_KEY_FILE` and `CRM_KEY`. An older `keeper.json` is still read, with one log line for each old
  name. Names you set by hand elsewhere (a compose file of your own) must be changed, and need
  `CRM_KIND=twenty` too.
- **Saving a CRM in the console takes its key away from agents without the `crm` capability**, also
  where your own installation file had given it to them.
- **Approval cards made before the update are refused.** Ask again.
- **"Run without asking" for lookups is replaced** by the three levels above.
- **Others may ask is on by default** in each channel from the first time you mention a chief of staff
  there.
- **Slack file permissions** must be added by hand to an existing app.

## Moving from rc.15

1. Make sure backups are switched on and verified.
2. When rc.16 has been cut, run `sudo lares update --release <the rc.16 release name>`.
3. In each existing Slack app, add the bot permissions `files:read` and `files:write` under OAuth &
   Permissions and install the app to the workspace again.
4. Under Settings, Connections, check the level of each outside tool.
5. After mentioning the agent in your channels, open Settings, Connections, Slack and switch
   **Others may ask here** off where you do not want to pay for other people.
6. Ask again for anything that was waiting for approval.
7. Run `sudo lares doctor`.

## Database files

rc.16 adds five files in `services/box/sql/`, and a fresh install applies the files up to 047. There is
no file numbered `010`.

| File | What it does |
| --- | --- |
| `043_agent_mailbox_send.sql` | The sending switch on a mailbox choice, off by default |
| `044_access_hash.sql` | Lets a talk-only edit keep web chats |
| `045_voice_exemplar_languages.sql` | More languages for writing-style examples; stored `no` becomes `nb` |
| `046_outside_rooms.sql` | The channels list and its switch |
| `047_crm_neutral_names.sql` | Rewrites stored CRM names and expires waiting CRM cards |

## Known limits

- A tool that changes something and needs approval is approved in web chat only. It is not offered in
  Slack or Telegram chats.
- Telegram groups get no outside tools. Channels are listed by their id when no name is known.
- A creative agent does not answer other people in a channel.
- **Models and keys** cannot change the Brain job. No model shows "★ Recommended" yet, and "Not
  counted" shows only during the visit where it was saved.
- The memory search key cannot be replaced from the console or with a command.
- Pipedrive is not in rc.16.
- The server helper has not been tried on a real server in three cases: updating a server that does
  not have it yet, restarting the whole machine, and rolling back to a release from before it.
- After a talk-only edit, an approved outside-tool call is refused until the tool's token is connected
  again.
- Twenty is the only CRM that can be connected from the console. The key check was tried against a
  real Twenty; connecting one from start to finish was not.
- Saving or disconnecting the CRM stops a People sync that reads it, until you run and accept a new
  preview.
- After a change of CRM, waiting suggestions that point at records in the old one are not marked as
  out of date.
- The live probes for a Slack room mention and for Karakeep have not been run.
- The Notion sync cannot tell another installation of the same CRM from one where every person on
  your People pages has been deleted. In both cases the pages are marked as from a previous CRM, and
  a new person with one of their addresses takes that page over: its name is replaced and what you
  wrote on it stays.

## Dependency version check

Run on 8 December 2026 against main `081d7b9d`.

**Updated (published security fixes):**

- undici 8.12.4 to 8.14.1; 7.30.1 and 7.30.2 (inside other packages) to 7.30.5. 14 advisories published
  4 December, several high.
- Squid 7.6 on Alpine 3.24.2 to Squid 7.8 on Alpine 3.25.0. GHSA-9vhr-vcrv-x837 (high),
  GHSA-j9pf-q9f6-v44c (medium), GHSA-vh99-xw7j-fx5c (low), published 12 September, missed at rc.15.
- minimatch 11.0.9 to 11.0.11. GHSA-3924-r96c-gp9w (low).
- React and React DOM 19.3.0 to 19.3.1 (goes with the React Server Components fix GHSA-xqc2-xf4c-x3h3;
  the packages named there are bundled inside Next.js, whose own fix we already had).

`pnpm audit --prod` after the change: no known vulnerabilities.

**Held, owner decision 8 December:** the LiteLLM gateway 1.101.6 (latest 1.112.3, long-term line
1.108.27) waits for rc.17. This is an exception to the rule that a published security fix ships first.
New since rc.15: GHSA-mr5r-2ffj-28wp (high, Gemini managed-agent routes, affects 1.101.6); the adapter
forwards only three model routes and a fixed list of control routes, so it refuses them (from reading
code, not an exploit test). The advisories listed in [rc.15-notes.md](rc.15-notes.md) still apply as
written there.

**Waits for rc.17:** eve 1.0.1 (latest 1.10.0; no advisory; monthly bump overdue); ai 7.0.172 (7.1.1),
@ai-sdk/anthropic 4.0.104 (4.0.115), @ai-sdk/openai-compatible 3.0.92 (3.0.100),
@workflow/world-postgres 5.2.0 (5.5.3): move with eve; pnpm 9.15.0 (12.26.0; high advisories fixed only
from 10.34.5; build time only, removed from shipped images); OpenTelemetry 0.222.0 / 2.11.0
(0.302.0 / 3.1.2); typescript in the console 6.0.3 (7.0.2); unpdf 1.8.1 (3.0.0); jsdom 30.1.2 (31.0.1);
googleapis 183 (191); @types/node follows Node 24.

**Waits, no advisory against ours:** next 16.4.6 (16.5.1), jose 6.2.12 (6.3.0), openid-client 6.8.8
(6.9.1), sharp 0.35.5 (0.35.6), just-bash 3.6.0 (3.6.2), @notionhq/client 5.27 (5.34),
microsoft-graph-client 3.0.7 (3.1.0), googleapis-common 9.1 (9.4), commander, lucide-react, radix-ui,
mammoth, postcss, vite, tailwind (minor or patch), testcontainers 12.2.0 (12.2.2), Trivy 0.75.0
(0.77.0), Docker CLI 29.9.0 (29.10.1; recent advisories are in the engine, not the CLI).

**Current:** Node 24 (floating tag), Postgres 16.16 and pgvector 0.8.7, Caddy 2.11.9; Debian bookworm
is not end of life. The MCP SDK is not a direct dependency; eve's bundled
@modelcontextprotocol/server 2.4.0 is past every fixed version. The Chat SDK bundled in eve is 4.44.0.
The only patch is `patches/eve.patch`, unchanged.

The prompt-cache live probe was not required: none of eve, the AI SDK, the Anthropic package or the
gateway changed.

After that check, further published security fixes went in: protobufjs, cross-spawn, glob, semver,
undici, Next.js, papaparse and parse5. The check is run again when the release is cut.

## Model prices

Model prices were last checked on 8 December 2026. All matched.
