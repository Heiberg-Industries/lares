# Installing Lares on your own server

This guide takes a technical self-hoster from an empty server to a running console with the
backup jobs in place. It follows the one **tested path**: a fresh Ubuntu server with Docker, and one downloaded script,
`get-lares.sh`, which sets everything else up. Read
[ADR-0022](decisions/0022-the-tested-install-path.md) for what "tested path" means.
**Open alpha. Lares works, but expect rough edges. Try it on a server you can throw away. Help is best effort.**
There is no tagged release yet, only release candidates.

**This way of installing, updating and rolling back works for rc.12 and later only.** Earlier
release candidates do not carry the files `get-lares.sh` needs. A server installed before rc.12
switches over once; see the [rc.12 notes](releases/rc.12-notes.md#switching-a-server-installed-before-rc12).

Installing through a coding agent (Claude Code, Codex)? Point it at
[Installing Lares with a coding agent](install-with-an-agent.md); it drives this guide for you.

The installer prepares the infrastructure and Console, then leaves the owner to sign in, confirm
this host and complete explicit model budget setup. Creating the first agent and talking to it
happens afterwards in the console; [Using the console](how-to/using-the-console.md) is a tour of
its pages.

Since rc.13, fresh installations use the included LiteLLM gateway for member-budget enforcement;
there is no installer choice for an external LiteLLM. A repair keeps the saved gateway address, so
an older external endpoint remains configured as before, but this release does not claim Keeper
member-budget enforcement for that legacy setup.

## 1. What you need

- **A server.** Ubuntu 24.04, x86-64, root SSH access, at least 6 GiB of memory and 20 GiB of
  free disk. The installer refuses a smaller box and prints the numbers it found. Other Linux
  distributions and macOS are best-effort and have not been tried.
- **Ports 80 and 443 free.** Caddy listens on both and fetches its own certificate.
- **A domain name** whose A record already points at the server (for example `example.com`).
  The installer checks this before it writes anything and stops if the name does not resolve to
  this machine.
- **An AI key.** To install, you need an Anthropic API key. A chat subscription does not include
  API access. In this release only Anthropic models are on the tested path. OpenAI and Mistral keys
  can be added after the install, for some jobs (section 6, "Change the model for a job"). The
  installer does not test the key with a model call; after sign-in, the owner completes explicit
  model budget setup before creating an agent.
- **A Google OAuth client for console sign-in.** Create an OAuth web client in your Google Cloud
  project and register the redirect address `https://example.com/api/auth/callback` (with your
  own domain). You need its client id and client secret. Letting the chief of staff work on your
  Gmail, Calendar and Drive later needs a second client in a Google Cloud project with those three
  APIs switched on (section 8); that is set up after the install, not during it.
- **On the server:** Docker with Compose v2, `curl`, and `python3`. That is all. There is no Node.js,
  no pnpm and no checkout of the code on the server. `python3` runs parts of the installer, the server
  helper (section 6) and a few repair steps; Ubuntu 24.04 already has it. As root:

  ```bash
  apt-get install -y docker.io docker-compose-v2 curl python3
  ```
- **A place for backups** that is not this server: an SFTP host, an S3-compatible bucket, or a
  second disk. See section 9.
- **A chat channel.** None is needed to install. Web chat in the console is the first door; every
  agent has it. Slack and Telegram are connected afterwards, and the chief of staff's mailbox is
  your own Google account, chosen on the agent's page (section 8).

Set the server's time zone before you install (`timedatectl set-timezone <zone>`). The installer
reads it and uses it as the owner's clock for quiet hours and briefs. It does not ask.

## 2. Getting the installer and the images

Nothing is built on your server, and you do not clone the code. Images are built in CI and pulled
by digest. A release is a small file that lists the digest of every image. It lives in the
[`releases/`](https://github.com/Heiberg-Industries/lares/tree/main/releases) folder of this
repository. A release is named by its full file name without `.json`, for example
`2026-12-02-rc.15`: the date, then `rc.` and a number. Use the whole name; a short name such as
`rc.12` or the word `latest` is refused. Use rc.12 or a later one (see the note at the top).

On the server, as root, download the one script and read it before you run it:

```bash
curl -fsSLO https://raw.githubusercontent.com/Heiberg-Industries/lares/main/services/box/ops/get-lares.sh
less get-lares.sh
```

Running it with a release name (section 5) does this, in order:

1. checks the server and prints every problem it finds in one pass, changing nothing;
2. downloads that release's file from the `releases/` folder;
3. pulls the release's engine image by its digest and unpacks the installer scripts from it into
   `/opt/lares/releases/<name>/`;
4. runs the installer from there (`install.sh`);
5. only when the installer succeeded, points `/opt/lares/current` at that release and installs the
   `lares` command in `/usr/local/bin`.

It reaches two hosts only, `raw.githubusercontent.com` and `ghcr.io`, and only when you run it.
Nothing is piped into a shell, and nothing is sent anywhere. The installer renders a Compose
file from the release file and starts it; Docker pulls each image by its digest.

## 3. The folder layout

The installer creates these. You do not make them by hand, except the optional `installation`
folder in section 7.

| Path | What it holds |
| --- | --- |
| `/etc/lares/secrets/` | The installation's secrets, one file each (section 4). Never commit or copy these off the server in plain text. |
| `/etc/lares/installation.env` | The answers to the installer's questions (section 4). |
| `/etc/lares/console-oauth.env` | The Google sign-in client for the console. You create it (section 5). |
| `/etc/lares/keeper.json` | The keeper's configuration, rendered from the release file. |
| `/opt/lares/releases/<name>/` | The installer and update scripts of each release you have installed, one folder per release. |
| `/opt/lares/current` | A link to the release in use. `/usr/local/bin/lares` points through it. |
| `/opt/lares/previous` | A link to the release before the last `lares update`. One level only (section 10). |
| `/opt/lares/compose.yaml` | The rendered stack: database, console, gateway, Caddy. |
| `/opt/lares/compose.lares-keeper.yaml` | The keeper and the egress proxy. |
| `/srv/lares/agents/<name>/` | One folder per agent: `agent.json`, `duties.md`, `voice.md`. Written by the keeper when you save an agent in the console. |
| `/srv/lares/retired/` | Definitions of retired agents. |
| `/srv/lares/secrets/` | Keys the keeper creates per agent. Keeper-owned. |
| `/srv/lares/installation/` | Optional. Your installation's own data, such as the deadline calendar (section 7). |
| `/srv/taste/` | The console's taste store. |
| `/var/lib/lares/postgres/` | The database files. |

An agent is a definition, not a build ([ADR-0015](decisions/0015-agents-are-definitions-resolved-at-runtime.md)).
You do not write `agent.json`, `duties.md` or `voice.md` by hand to install. The console's
"new agent" page creates them from a role template and the keeper saves them. If you already
have agents on another server, bring them across as folders instead: see "Bring your existing
agents" in section 6.

## 4. Settings and secrets

**Secrets** are files in `/etc/lares/secrets/`, owned by root with group id 10001, mode 0440.
They are never environment values. The installer generates these once and never overwrites an
existing file: `console-session-secret`, `database-password`, `eve-route-password`,
`gateway-key`, `gateway-master-key` and `token-enc-key`. It writes your model key to
`model-provider-key`, and a later run keeps that file as it is. To replace the key, see "Replace
the model provider key" in section 6.

Back up `token-enc-key` and `model-provider-key` somewhere safe. If `token-enc-key` is lost,
every saved sign-in to an outside service becomes unreadable (you would reconnect them).

**Settings** the installer asks for, once, and writes to `/etc/lares/installation.env`:

1. the domain,
2. your e-mail address,
3. your name,
4. one AI key (read without echo, written straight to its secret file).

The installer recognises the service from how the key starts: `sk-ant-` is Anthropic, another
`sk-` key is OpenAI. A key with neither start (a Mistral key, for example) makes it ask which
service it is. In this release only an Anthropic key completes the install: an OpenAI or Mistral
key is refused, and a key pasted in that run is not kept.

You can answer without prompts: `--domain`, `--email`, `--name`, and `--model-key-file <path>`
(a file holding only the key). `--model-service anthropic` names the service when the key's start
does not. Never pass the key itself as an argument.

The same file also gets `OWNER_HOME_TZ`, the legacy `CONSOLE_ALLOWED_EMAILS` setting, the
gateway address and the default model alias. The legacy email list no longer admits anyone.
After the designated owner has linked their exact provider identity (section 6), they invite
another person from **Members** in the console. Other admitted members receive only their own
membership and sign-out page while shared resource access is being integrated.

The installation and agent settings registry is
`packages/vault-format/src/settings.ts`. Current console provider-admission settings and
first-owner setup is described in [member admission](member-authority.md#first-owner-setup-on-fresh-installations).

## 5. Running the installer

First save the console's Google client. On a fresh server the folder does not exist yet, so
create it first:

```bash
mkdir -p /etc/lares
```

Then create `/etc/lares/console-oauth.env`, owned by root, mode 0600, with two lines. Put the
bare values in, without quotes:

```
GOOGLE_CLIENT_ID_CONSOLE=<client id ending in .apps.googleusercontent.com>
GOOGLE_CLIENT_SECRET_CONSOLE=<client secret>
```

If you skip this, the installer does everything else and stops at the end, telling you to create
the file and run it again. Nothing is lost.

Running the installer again is always safe. A re-run keeps the Google mail and calendar settings
you connected earlier and any agent environment values you set by hand in `keeper.json` (a value
that no longer passes the keeper's checks is dropped, with a line saying which), and it restarts the keeper only when its settings file
(`/etc/lares/keeper.json`) actually changed. If that file has been damaged by hand and cannot be
read, the installer stops and says so, without touching it.

Check the server without changing anything. Use the full release name from section 2 (shown here
as `<release-name>`):

```bash
bash get-lares.sh --release <release-name> --dry-run
```

This still downloads the release's engine image, because the installer's checks live in it. It
writes nothing under `/etc`, `/srv` or `/opt/lares`. It prints every problem it finds in one pass,
each with a fix to paste. Fix them, then run the real install:

```bash
bash get-lares.sh --release <release-name>
```

On a fresh server the real run first asks whether to start fresh or check a backup archive.
Press Enter to start fresh. (`--dry-run` does not ask.) For an unattended run, add `--yes` and the
answers. Every option that `get-lares.sh` does not use itself is handed to the installer unchanged:

```bash
bash get-lares.sh --release <release-name> --yes \
  --domain example.com --email you@example.com --name "Your Name" \
  --model-key-file /root/model-key.txt
```

The installer then, in order: generates the secrets, writes the four answers, renders the stack,
prepares and verifies the database offline, starts Console and Caddy, makes you the first member
of the installation, configures the keeper, waits until the keeper answers and checks that
Console answers at `https://example.com`. It does not start the gateway or make a model call. After the owner
confirms this host and completes explicit model budget setup, they can create an agent. Only after
the installer succeeds does `get-lares.sh` switch `/opt/lares/current` to the release and install
the `lares` command.

It is safe to run again after any failure, with the same command. A secret or answer that already
exists is left as it is. An existing `/srv/lares` makes the run an update of what is there, not a
fresh start. A failed download or image pull changes nothing.

Exit codes (both `get-lares.sh` and the installer): 64 bad arguments, 75 a download, an image
pull or a service did not work or become ready in time, 77 not root, 78 a check failed (the reason
is printed).

`--restore <archive>` only checks that a backup archive is genuine and reports what it holds. It
does not restore. To restore onto a new server, see section 9. The
[export and restore runbook](runbooks/export-and-teardown.md) has the by-hand background.

## 6. First start and checking it worked

When the installer finishes it prints `https://example.com/sign-in`. Infrastructure and Console
are ready. The installer does not start or stop the gateway: a fresh install leaves it stopped,
and a repair leaves an existing gateway as it was. No model call or conversation was tested. Sign
in to confirm this host and finish explicit model budget setup before creating an agent.
To check the stack:

```bash
docker compose -f /opt/lares/compose.yaml ps
docker compose -f /opt/lares/compose.yaml logs --tail 200 console caddy
```

You should see `db`, `console` and `caddy` running. The gateway starts during `sudo lares budget
setup`, described below. The keeper and the egress
proxy run from `/opt/lares/compose.lares-keeper.yaml`; list them with
`env -u COMPOSE_FILE docker compose --env-file /etc/lares/keeper.env ps`.

**Before the first owner sign-in on a fresh installation**, use the existing sign-in page to
confirm the provider account. An email address and a working Google client are not enough to
admit the owner. After a successful provider check, the page shows the exact provider account
tuple and this installation's public origin; it does not show the owner's internal id or the
organisation id, sign you in, or link the account.

1. Check that the public origin is your installation and that the provider account tuple is the
   account you chose. Copy the complete JSON shown there. This five-minute browser display is
   discovery only. Copied JSON is an untrusted, exact pin proposal: it has no freshness authority
   and cannot sign anyone in.
2. On the installing server, run `sudo lares owner-bootstrap`. Paste the JSON at the protected
   prompt. The command checks protected installation settings and live database state to confirm
   that first-owner admission is still unused, then saves the exact provider tuple in an
   owner-and-organisation-bound envelope in the protected Console settings. It does not create a
   sign-in or make the copied tuple fresh proof.
3. Recreate only Console so it reads the changed settings. This keeps the installed image:

   ```bash
   sudo COMPOSE_IGNORE_ORPHANS=1 docker compose -f /opt/lares/compose.yaml up -d --no-deps --force-recreate console
   ```

   If Docker ever suggests `--remove-orphans`, do not use it. The keeper and the egress proxy are
   in a second Compose file, so Docker calls them orphans and that flag would delete them.

Return to the sign-in page and sign in again with the same provider account. Only this new,
successfully verified callback links the identity to the existing owner and creates the normal
sign-in session. The setup display expires after five minutes; the copied JSON itself is not an
expiring proof or credential. If the browser display expires before you copy it, sign in again
to obtain another display. After successful binding, the setup path closes and future sign-ins
use the stored identity binding. This bootstrap is only for the first owner on a fresh
installation. Existing installations or a setup that is no longer fresh require separately
reviewed recovery; do not set or edit the protected mapping by hand.

**Switch model spending on.** After confirming this host, and before creating an agent, run this on
the server:

```bash
sudo lares budget setup
```

It asks for two monthly limits in US dollars: the most the whole installation may spend, and the
most one person may spend. It shows the model and its prices for you to confirm against your
provider's current pricing page, and it shows how much each model call holds until it finishes. A
per-person limit below that hold is refused. It then creates the spending records and starts the
gateway. The console cannot manage agents while this runs.

If it is interrupted, run the same command again: it continues with the answers you already gave.
The exception is the first few seconds, while it creates the two ledgers. That step cannot be
repeated and has no reset, so the command stops and says so. Nothing has been spent at that point;
on a new server the fix is to wipe it and install again.

**Create and start your first agent.** Create it on `/settings/personality/new`, adopt it on its **Access** tab,
then start it on the server:

```bash
sudo lares agent start <name>
```

**Adding another person.** Create an invitation from **Members** and have them sign in once; changing
the legacy email list has no effect on admission. Give them access on the agent's **Access** tab, then
run:

```bash
sudo lares agent start <name> --member <their-email>
```

The agent keeps running. If they have no monthly limit yet they get the per-person limit from budget
setup, so to give someone a different limit, set it on **Members** before this command.

These limits apply today:

- Once a person is connected, their limit cannot be changed, and the installation limit cannot be
  changed once the first agent has started.
- One person can be connected to several agents. Each agent gets its own key, and all of them
  spend from that person's one monthly limit.
- Limits are per UTC calendar month. A new month opens by itself at 00:00 UTC on the first, with
  the same limits counted from zero; unused money does not carry over. A model step in progress
  right at that moment can fail once, and the agent's next step works. If the month cannot open,
  agents stop spending and the keeper's log says how many accounts are affected.
- A model call that failed, was cancelled or never reported its usage keeps holding its full
  reservation against that person's limit and the installation limit until the month ends. Many of
  these, for example during a provider outage, can use up a limit for the rest of the month. There is
  no command to release one; the next month starts clear of them.
- If `lares agent start` stops while creating a person's key and cannot tell whether the key was
  made, it does not retry. That key stays blocked and cannot spend, but there is no clean-up command
  yet.
- Deleting an agent switches off its spending keys. The person can start another agent, which
  spends from the same monthly limit.

**After the spending policy's models changed.** Each spending key is tied to the set of models the reviewed
spending policy names. If that set changes, no existing key can spend until you run this on the
server:

```bash
sudo lares budget replace-keys
```

It asks first, switches the old keys off, makes new ones and starts again the agents that were
running. Agents cannot use a model until it has finished. Limits and what was spent this month are
unchanged; if the new policy would change limits or the price of a job whose model stayed, it refuses
and changes nothing. If it is interrupted, run it again. Until it has finished, deleting an agent,
removing a member and giving a new agent a key are refused. When every key already matches, it says
so and changes nothing. Changing a job's model moves the keys itself (see "Change the model for a
job" below), so you need this command only when another command tells you to run it. This guide does
not describe editing the spending policy.

To end the session, use **Sign out** at the bottom of the sidebar.

To check the installation from the command line, run `lares doctor`, a read-only check that says in
plain sentences what is wrong and what to type to fix it (settings, database, migrations, owner,
backup record, open repairs, agent store permissions, model provider key):

```bash
lares doctor
```

It runs in a short-lived container of the engine image, so it needs nothing installed on the
server. It changes nothing and makes no network call unless you add `--test-model`:

```bash
sudo lares doctor --test-model
```

With `--test-model`, it asks your model provider whether it accepts this installation's provider
key. That call is free and does no model work, and when the key is refused the check says so
plainly. It does not send a test completion: the built-in gateway takes only calls the spending
limits have approved, and this command cannot ask for that approval. (For a gateway of your own,
add `--gateway <url> --alias <name> --key-file <path>`, with the key file as a full path, to send
that gateway one tiny, paid completion instead.) Exit code 0 means nothing failed; 1 means at
least one check did. More in [`services/box/README.md`](../services/box/README.md#lares-doctor).

### Replace the model provider key

If your model provider key stops working, for example because you deleted it at the provider,
`sudo lares doctor --test-model` says the provider key was refused. Put the new key in a private
file (`chmod 600`) and run:

```bash
sudo lares provider-key set --key-file /root/new-model-key
```

It replaces `/etc/lares/secrets/model-provider-key` in one step, as the installer writes it
(owned by root, the file's group kept, mode 0440), and never prints the key. Then it restarts the
model gateway, the only service that reads the key; a model call under way at that moment is cut
off, and nothing else is restarted. With `--key-file -` it reads a key piped to it, for example
from a password manager's command line; it is not meant for typing, because the key would show on
screen. Delete your copy of the file afterwards. An agent that has a key of its own
(`lares agent provider-key set`) keeps using that one. The console cannot replace this key.

### The server helper

Two things you can do in the console change files on the server: changing the model for a job, and
saving or removing an OpenAI or Mistral key. A small root helper on the server does them, and also
lists the vendors' models for the console. The install turns it on, and so does `lares update`.

`sudo lares doctor` says whether it is on. If it is not (a server without systemd cannot run it, for
example), fix the reason the install or update printed, then run:

```bash
sudo lares host-helper enable
```

If the keeper cannot reach the helper yet, the command says so and prints the `lares update` command
that recreates it, saving the keeper's log first. Run that command. The rest of Lares works without
the helper, and so do `lares provider-key set` and `lares models set`.

### Change the model for a job

Lares uses a main model (**Brain**) and three other jobs, **Writer**, **Utility** and **Gate**. Each
of those three can run on a model from Anthropic, OpenAI or Mistral, when that service has a saved
key. The Anthropic key is the one you installed with. You add an OpenAI or Mistral key in the
console under **Settings → Connections** (this needs the server helper). The main model cannot be
changed in this release. Only Anthropic models are on the tested path.

In the console, the owner opens **Settings → Advanced → Models and keys**, chooses a model and
presses **Save** (this needs the server helper). On the server, after model budget setup, the same
change is:

```bash
sudo lares models set --utility-model <provider/model>
```

`--writer-model` and `--gate-model` work the same way. It shows the prices and asks before it changes
anything. For a model it has no price for, give the price with
`--utility-prices input,output,cacheRead,cacheWrite` (US dollars per million tokens), or leave the
job out of the spending limits with `--utility-not-counted`, which asks you to confirm: that job can
then spend without any limit.

The change restarts the model gateway and the keeper and moves the spending keys, and agents cannot
use a model while the keys move. Limits and what was spent this month stay as they are. A job used by
an agent that pays with its own key cannot move to another service. If the command stops half-way,
run it again with the same models, or run what it tells you to.

### Bring your existing agents

If you ran Lares before, each of your agents is a folder with three files: `agent.json`,
`duties.md` and `voice.md`. Copy those folders to this server (for example into
`/root/old-agents/`, one folder per agent), then run:

```bash
sudo lares agent import /root/old-agents
```

The folder you name can be one agent's folder, or a folder of agent folders. Do not copy
them into `/srv/lares/agents` yourself; the keeper writes that folder.

The command lists what it will create (each agent's name, role and model) and asks for a yes.
Add `--yes` to skip the question. Each agent is created the same way as in the console's
"new agent" page, with the same checks, and each is handled separately: one that is refused does
not stop the others, and the summary at the end says which were created and why any were refused.

What to know first:

- **The agent limit.** Before importing, raise the agent limit on **Settings → Advanced → Models and
  keys** to the
  number of agents you will import (plus any this server already has). The command checks the
  limit for the whole batch before it creates anything; if the limit is too low it says which
  number to set and imports nothing.
- **Keys are new.** Each agent gets a fresh key on this server. Nothing secret is read from the
  folders.
- **Sign-ins for chat doors and outside tools are not in the folders.** A door that needs one
  (Slack, Telegram) is refused until its token is in `/srv/lares/secrets`. Bring those across
  with the secrets bundle (see "Restoring onto a new server" in section 9), then run the
  import again.
- **Roles.** An agent's role must be `chief-of-staff` or `creative`. A definition whose role
  is no longer part of the engine (for example `travel`) is refused by name. Keep its folder
  as data; it is not imported and does not run.
- **Names.** A name that already exists on this server is refused. Rename the folder's agent
  in its `agent.json` first, or retire the existing one.
- **The Vault is separate.** Notes and memory are not part of an agent folder.

When an agent is created, adopt it on its Access tab in the console, then start it with
`sudo lares agent start <name>`. Importing needs no restore and no backup.

## 7. The console and the deadline calendar file

The console is the web page at your domain. Use it to create and edit agents, grant what they
may touch, connect integrations, choose where messages go and check backup and model status
([Using the console](how-to/using-the-console.md)). Caddy is the only public listener; Postgres is
bound to the server's loopback address only.

The **Deadlines** page can show a standing yearly calendar of statutory deadlines. The engine
ships none. It is installation data, in a JSON file you write:

```json
{
  "jurisdiction": "Example jurisdiction",
  "rules": [
    {
      "key": "annual-report",
      "title": "File the annual report",
      "month": 7,
      "day": 31,
      "yearOffset": 1,
      "recurrence": "yearly",
      "consequence": "A late fee applies."
    }
  ]
}
```

`month` is 1 to 12, `day` 1 to 31, `yearOffset` 0 or 1 (1 means the deadline falls in the year
after the fiscal year it concerns), and `recurrence` is `none`, `yearly`, `bimonthly` or
`monthly`. Every rule needs a unique `key`. Without the file, the page works for deadlines you
add one at a time.

Put the file in the installation folder and make it readable by the console, which runs as user
10001:

```bash
mkdir -p /srv/lares/installation
chmod 0755 /srv/lares/installation
cp deadline-calendar.json /srv/lares/installation/deadline-calendar.json
chmod 0644 /srv/lares/installation/deadline-calendar.json
```

Then run the installer again, with the same release name:

```bash
bash get-lares.sh --release <release-name>
```

When `/srv/lares/installation/deadline-calendar.json` exists, the installer mounts it into the
console container read-only, at the same path, and sets `DEADLINE_CALENDAR_FILE` to it. Every
later run keeps doing so, so you never edit `/opt/lares/compose.yaml` by hand. If the file is
there before the first install, the first run picks it up.

The backup, the export and the restore drill include `/srv/lares/installation` when it exists.

The installer also gives your chief-of-staff agent the same file when it exists, read-only, and
tells the agent where to find it. A chief of staff created after the re-run has it from the
start. One that already runs gets it the next time the keeper restarts it; saving its
definition does not restart it. To restart it now, open **General** in the console, and under
**Console address** enter the address you open the console at and press **Save**. Every
running chief of staff restarts, which takes about a minute, and the page names the agents it
restarted. An agent with changes waiting is not restarted then: press **Apply connection
changes** on its page instead, which restarts it with the file too. An agent that is held, for
example one whose spending key has not been started yet, is not restarted by that save either; it
picks the file up when it next starts. The creative agent never gets it. If the calendar is a link or a folder rather than a plain file, the installer prints a
warning and leaves the agent without it.

Once the chief of staff has the file, keep it in place. If you remove it, run the installer again
before you next change that agent; until then the keeper refuses to apply the agent, because the
file it was told to mount is missing.

## 8. Doors, outside tools and integrations

After your first agent runs, connect what it needs from the console. A **door** is a way to reach
an agent. Web chat always exists. Slack and Telegram are chat doors. The chief of staff can also
work on one of your own Google mailboxes; you connect the account on **Your accounts** and choose
it on the agent's Access tab (E-mail, below).

The installer already stored your public address as the door address, so nothing needs editing
on the server. Open the agent in the console and use its "Connect doors" section. You paste the
bot's credentials and press "Connect". The console then saves them, checks them with Telegram or
Slack, switches the door on, applies it to the agent (which restarts it, about a minute) and
prepares a one-time connection that is valid for 10 minutes. Until you complete that last step,
nobody can use the door. When you do, the page notices by itself, applies the last change and
reloads. A door you have not touched reads "Not set up".

**Telegram** (chief-of-staff agent):

1. In Telegram, open the verified @BotFather account and send `/newbot`. Give the bot the
   agent's display name and a username ending in `bot`. Copy the token it gives you; treat it as
   a password.
2. In the agent's "Connect doors" section, paste the token under Telegram and press "Connect".
3. When "Tap to connect" appears, tap it on your phone (or open it in Telegram) and press Start.
   That is the whole connection; nothing is copied or typed.

**Slack** (chief-of-staff and creative agents):

1. Press "Create this Slack app from its manifest" (or "Copy manifest" and paste it under Create
   new app, From a manifest). Slack opens with the app filled in, including this installation's
   request addresses; confirm it.
2. Install the app into your workspace. From it, copy the Bot User OAuth Token (under OAuth &
   Permissions) and the Signing Secret (under Basic Information).
3. Paste both under Slack and press "Connect".
4. When the console shows the message to send, open a direct message with the app in Slack and
   send exactly that (for example `claim 0123...`; "Copy" puts it on your clipboard).

To use the agent in a channel, invite the app to that channel and mention it there. The people it
answers in a direct message (usually just you) can ask it there. In a channel it answers from general
knowledge and the public Lares pages. A chief of staff also has public transport and outside tools
set as Public lookup there, and you can ask it to look up your contacts (when contacts are
connected), deadlines and reminders, read-only; everyone in the channel can read what it finds. It is
not given your mail, calendar, notes or what you asked it to remember, and no Private lookup or tool
that changes something runs in a channel. When you ask it for something it can only do in a direct
message, it tells you to write to it there, and anything that needs your approval has to be asked for
in a direct message, never in the channel. A private channel counts as a channel here too.

**Other people in a channel.** Once you have mentioned a chief of staff in a channel, anyone else
there can ask it too, by mentioning it. They never can in a direct message. **You pay for their
turns**, within your monthly limit. They get general knowledge, the public Lares pages, public
transport and Public lookups, and nothing of yours. A channel can include guests and people from
other companies. Each channel has the switch **Others may ask here**, **on by default**: open
**Settings → Connections → Slack**, **Channels**. Only the installation's owner sees and changes it. A
channel shows by its id when no name is known. Switched off, other people get no answer in that
channel. A creative agent never answers other people. Telegram groups get no outside tools.

A conversation in a channel is stored. What you say there is learned from the same way a direct
message is; what other people say there is never learned from. To export or erase what one of them
said, see [erasing a person](how-to/erasing-a-person.md#someone-who-is-not-a-member).

A Slack app you made before this was added does not hear mentions by itself. In the app's settings
on Slack, add the bot permission `app_mentions:read` under OAuth & Permissions and the bot event
`app_mention` under Event Subscriptions, then install the app to your workspace again, then invite
the app to a channel.

A Slack app you made before file permissions were added needs two more bot permissions for files a
person sends and for long replies sent as a snippet: under OAuth & Permissions add `files:read` and
`files:write`, then install the app to your workspace again.

Slack shows an app as an agent, not just an app, when its manifest has the `agent_view` setting
and the bot permission `assistant:write`. The console's manifest has both. A Slack app you made
earlier shows as an app until you open it at api.slack.com/apps, choose App Manifest, paste the
console's current manifest (Copy manifest), save, and install the app again. Switching to agent
view cannot be undone in Slack, and a full refresh of Slack shows the label. Some Slack AI features
need a paid Slack plan. A manifest cannot carry the picture: upload it under Basic Information,
Display Information, App icon.

**E-mail** (chief-of-staff agent). The agent works on one of your own Google mailboxes. It sorts
new mail and writes reply drafts in Gmail; it sends nothing unless you switch sending on (below).
With the drafts permission it reads your
Drive files when you send it a Docs link, and adds or changes calendar events, each one only after
you approve it. It needs its own Google client, separate from the sign-in client from section 5.
Set it up in your Google Cloud project first:

- **Switch on three APIs.** Under "APIs & Services", "Library", enable the **Gmail API**, the
  **Google Calendar API** and the **Google Drive API**. Without them Google refuses the agent's
  calls even though the sign-in worked.
- **List five scopes on the consent screen:** `gmail.readonly`, `gmail.compose` (drafts),
  `calendar.readonly`, `calendar.events` (events you approve) and `drive.readonly`. To let an agent
  send, also list `gmail.send`.
- **Keep the agent connected.** A project of type External that is still in "Testing" makes Google
  expire the agent's access after 7 days, so the agent would stop each week. Use an Internal
  Workspace project, or an External project in production.

Without this second client the console cannot connect a Google account: pressing "Connect Google" brings
you back to **Your accounts** with the message "Google could not be connected yet", and the console writes
one line about it to its log. The sign-in client from section 5 does not replace it.

Then:

1. Add `GOOGLE_CLIENT_ID_<ORG>` and `GOOGLE_CLIENT_SECRET_<ORG>` to `/etc/lares/console-oauth.env`
   (an explicit lower-case organisation id), and register
   `https://example.com/api/accounts/google/callback` (your domain) as a redirect address on that
   client.
2. Run `python3 /opt/lares/current/services/box/ops/configure-google-keeper.py --org <org>` as root. Then give the
   keeper the new files and recreate the console, in this order. The tool needs a chief of staff with an
   owner in the keeper settings; if it cannot find one, or the keeper already holds a Google setting that
   has no owner, it stops with a message and changes nothing:

   ```bash
   bash /opt/lares/current/services/box/ops/install.sh --yes --release /opt/lares/current/release.json
   COMPOSE_IGNORE_ORPHANS=1 docker compose -f /opt/lares/compose.yaml up -d --no-deps --force-recreate console
   ```

   The installer shows the keeper only the exact Google (and Microsoft) files its settings name, read-only,
   and recreates the keeper to do so; a plain restart does not add them. It refuses, and changes nothing, if
   one of those files is missing, is a link, is not owned by root or sits outside `/etc/lares/secrets/`.
   If an agent was left with changes waiting, press "Apply changes" on it in the console afterwards. See also
   [`integrations-and-accounts.md`](../services/console/docs/integrations-and-accounts.md#personal-google-consent).
3. Connect your Google account on **Your accounts**, choosing the permission that starts with
   "Read mailbox, calendar and Drive files, write drafts". Or do it from the agent: open it in the console, go to the Access
   tab, and under Mailbox press "Connect Google".
4. On the agent's Access tab, under Mailbox, choose the account in "Works on". No restart is
   needed. Only the agent's owner can choose, and only from their own accounts. If you later
   disconnect or reconnect the account, or the agent changes owner, the agent stops using the
   mailbox and the tab says why; after a reconnect, press "Confirm" to let it carry on.

**Sending (optional).** On the agent's Access tab, the **Sending** row has **Turn sending on**. It
is off by default and only the agent's owner can change it. If Google has not given the permission to
send, press **Reconnect to allow sending**; until then the agent only writes drafts. Every e-mail and
every calendar invite gets its own approval card with the exact recipient and text. Choosing another
account turns sending off again.

E-mail triage tells you about new mail on a chat door; where those messages go is your choice (next
subsection).

**A test brief.** Once a chief of staff's Slack or Telegram door reads "Connected", a button beside
it, "Send a test brief to Slack" (or Telegram), has the agent write this morning's brief now and send
it into that chat, starting with "Test brief". It arrives within about two minutes. It costs about one
normal brief from your own monthly limit, goes out even in quiet hours or do-not-disturb, and never
counts as the day's real brief. It is refused, with a sentence, when the agent is not running, the
door is not connected, the agent is shared with someone else, the morning brief is off, a test is
already on its way, or after ten in a day. On the tested path, the real-install check presses it
once for Slack and once for Telegram (stand-ins for both apps) and sees each brief arrive in its
chat and charged to you as an owner job.

### Choosing where messages go

Each agent starts some conversations itself: the morning and evening brief, the weekly summary,
nudges, deadline warnings, proposals, e-mail triage, meeting follow-ups, outreach replies, track
routing, the digest and reminders. On the agent's page, **Schedules** tab, **Where messages go**
is a grid: a row per kind of message, a column per door (web chat, Slack, Telegram). Number the
doors 1st, 2nd and 3rd per row. The message tries them in order and skips doors that are not
connected. **Web chat is always the last resort**, so a message is never dropped: if nothing you
chose is connected, it lands in web chat and the **Quiet hours and delivery** page records why ("Morning brief went
to web chat: Telegram is not connected"). A chief of staff made in the console starts with every
row on web chat; when you connect its first chat app, every row switches to that app first, then
web chat, and the "Connect doors" section says so. A second app changes nothing; number it in the
grid. An agent with nothing saved keeps its usual door, and falls back to web chat the same way. Quiet hours, do-not-disturb and daily limits apply to
whichever door is used. Saving a brief hour or a routing, or switching a chat door on, is refused
when it would put a brief inside the chosen door's quiet hours, with the fix in the message.

A brief can go out any time in the first 30 minutes of its hour, once a day. With no Google account
connected, or on an agent shared with someone else, no brief is sent and you get one plain message
saying why, once.

### The web chat inbox and approvals

Messages that land in web chat appear above the chat, with **Reply** and **Mark as read**; a dot
by "Chat" in the sidebar shows unread ones. Anything that needs your yes arrives as an approval
card, in the chat you replied from and under **Reviews**, where you can decide it from any
conversation. Sending mail or changing something outside the server goes through such a card unless you
have deliberately let that agent act on its own for it. Web chat can approve on a fresh installation that has no other door yet: when no chat door
or e-mail address has been connected, the signed-in owner (the administrator of the installation)
may approve; once a door is connected, that door's strict rules apply. (Telegram's one-tap
Approve and Reject buttons on proposals stay Telegram-only; Slack and web chat get the text.) On
Slack or Telegram, another person who taps an approval card is told that only the owner can answer
it.

### Meetings and Notion

The meeting follow-up schedule reads your meeting notes from a Notion database and has no built-in
default. It needs Notion connected, a chief-of-staff agent allowed to use it, and your meetings
database chosen:

1. Connect Notion under **Settings → Connections**, Notion (below).
2. On the same page, under **Which agents may use Notion**, switch on the chief-of-staff agent that
   writes your follow-ups.
3. Under **Meetings**, in "Where your meeting notes come from", paste your meetings database's link
   from Notion (Share, then Copy link) and choose **Find database**. The chief of staff looks the
   link up in Notion within a minute and shows the database it found; choose **Use this database**.

Only the installation's owner can choose it. Choosing restarts the agents that read it; the keeper
saves each agent's log first and waits up to two minutes for a reply to finish. An agent with other
changes waiting is left
alone and picks it up when you apply them. **Stop reading meeting notes** clears it. Until one is
chosen, the follow-up schedule skips each pass and the Meetings page says why; nothing else is
affected. The Meetings page also says how the follow-ups last went: when they last checked the
notes, what was sent, what waits for your approval or for a summary, or why they did not run.

**The Notion key itself.** On the Notion page under **Settings → Connections**, under **1. Connect**, you paste the key and choose
**Save and check**, then **Start using this key**. The installer makes the page ready for this on every run, so a new installation has
the key field from the start, and an installation that was set up before this was possible gets it
after the next `lares update`. If the page still says it is not ready to store a key, the earlier
configuration shows that Notion is already used another way (a service outside Lares allowed to
reach Notion, or an agent with its own key file); the installer prints one line saying which and
leaves it as it was for you to review. A key that is ready is never switched back by a later run.

**If a change to the key stopped half-way.** Starting a key, stopping Notion, or switching an agent on
or off under **Which agents may use Notion** stops the agents involved, moves the key and starts them
again. If that is cut off (the keeper was restarted, or an agent would not start), the Notion page says
"A change to the key stopped half-way", the agents it stopped may stay stopped, and the console refuses
other agent changes until it is finished. Finish it on the server:

```bash
sudo lares notion recover
```

It puts the key and the agents switched on for it back as they were before that change, starts again
the agents the change stopped, and prints which. It never calls Notion. Afterwards `docker ps` lists
those agents as running and the Notion page no longer says the change stopped half-way; make the
change again in the console. It works after a `lares update` too. If it cannot finish, it says why and
where the keeper's log line about it is; fix that and run it again. It reports "Nothing to recover"
when no change is waiting.

The choice is stored in the installation's database (as the meetings data source id), so running the
installer again keeps it. An older installation may still carry it in `/etc/lares/keeper.json` under
`defaultBindings["chief-of-staff"].environment.NOTION_MEETINGS_DATA_SOURCE_ID`; that value is used
until you choose one in the console, but the installer rewrites that file on every run, so choose it
in the console instead.

### Karakeep bookmarks (optional, not on the tested path)

Karakeep is a bookmark service. If you run one, you can connect it in the console: give its address and
its key on the connector form, and the digest pulls new saves into your inbox. The address may be on
your own network.

Karakeep is kept, but it is **not on the tested path** (see
[the tested install path](decisions/0022-the-tested-install-path.md)). Its Check and its bookmark sync have only
been run against test fixtures, never against a real Karakeep. The live probe
(`services/keeper/tests/live/karakeep.live.mts`) is committed and has not been run. If you connect Karakeep
and something does not work, say so; do not assume it was tried.

### The Notion sync (optional)

The Notion sync keeps two things in Notion up to date once an hour: the **Attendees** of your
meetings (read from the Google calendar) and your **People** records (read from the contacts
connection). It is off on every new installation and it needs no file edits. You set it up in the
console under **Settings → Connections**, Notion, People sync:

1. Choose the meetings database (on the **Meetings** page, above) and connect Notion (on the Notion
   page under **Settings → Connections**). Meeting attendees also need a connected Google calendar; People records need
   the contacts connection and a People database id, which you paste into the field there and
   Save. The card lists, in plain
   words, whatever is still missing.
2. Choose **Switch on**. Nothing runs yet.
3. Choose **Run preview**. The server reads Notion and your calendar once and writes nothing; it
   then shows, for each part, how many entries it would add, update, leave alone, or leave for you
   to look at. A preview can take a few minutes.
4. Read it. **Accept and start** starts the sync. Only the installation's owner can do any of this.

The acceptance belongs to the exact settings you previewed. If you change the Meetings database or
the People database, or the installation changes, the sync stops until you run and accept a new
preview. **Switch off** stops it and forgets the acceptance. The card shows when it last ran.

If you change CRM, People pages written from the old one are kept, and their **Source** gets
**(previous CRM)** added. A person in the new CRM with the same email address takes the page over,
so nobody is listed twice, and what you wrote on the page stays. Two people with one address, or one
address on two old pages, are left alone and counted for you to look at. Another installation of the
same CRM is recognised when it holds none of the record ids on your pages; that takes at least two
such pages, and a new CRM with no people in it yet is reported as an error until it has one.
The same recognition applies if, in the same CRM, every person on those pages has been deleted: the
pages are marked as from a previous CRM, and a new person with one of their addresses takes that page
over, with its name replaced and what you wrote on it kept.

Changing the Notion key (starting a new one, or stopping Notion, on the Notion page under **Settings → Connections**) stops the sync,
moves the key and starts it again, the same way it restarts agents. A restored installation never
starts syncing by itself: a restore removes the sync, switches it off and forgets the acceptance, so
you run and accept a new preview. This release syncs only attendees and People records; pages and
transcripts between your Vault and Notion are not part of it yet.

### Business data and other agent settings

A few chief-of-staff settings are set in the console, one block per area, not by editing
`/etc/lares/keeper.json` (the CRM's fields are chosen on the CRM's page, see "The CRM" above):

| Page | Block | What you set |
| --- | --- | --- |
| **Settings → Advanced → Business data and CRM** | Business data | Commercial brands, authority sender domains (each a short list) |
| **Settings → General** | Digest | Whether saved articles are filed `shared` or `private`, and the Slack user or channel the digest goes to |
| **Settings → General** | Telegram | Your Telegram bot's username |
| **Settings → General** | Console address | The https address where you open the console |

Only the installation's owner can change them. A value that does not fit is refused with a sentence
saying why. Saving restarts the agents that read it, as choosing the meetings database does; an empty
value cleared on purpose stays cleared. Each value is stored in the installation's database, so
running the installer again keeps it. A value an older installation carries in `keeper.json`
(`defaultBindings["chief-of-staff"].environment`) is used until you save one in the console, and
the page says which of the two you are looking at.

### Outside tools

Tools the engine does not ship come in as outside tool servers
([ADR-0019](decisions/0019-integrations.md)). Add one under **Settings → Connections**, **Add a custom
connection**: give a name and the server's address, then give agents access on its page. A server that
needs a key asks for a token there; a server that only offers its own sign-in page cannot be used yet.
See [outside tool tokens](runbooks/outside-tool-tokens.md).

Each tool has one of three levels. A tool the server marks as read-only starts as a Private lookup,
any other as Changes something; pressing **Give access** confirms what you see, and you change a
level later in the tool's menu. Only the installation's owner sets levels. If the server changes a
tool, its level is cleared until you review it again.

| Level | Web chat | Your private Slack or Telegram chat | Slack channel |
| --- | --- | --- | --- |
| Public lookup | runs | runs | runs, for anyone who may ask there |
| Private lookup | runs | runs | not offered |
| Changes something | asks with a card | not offered | not offered |

"Runs" has a limit: after the conversation has read text from outside, a lookup may ask first in web
chat and be refused in a chat app. A tool you put in the connector page's **Danger zone** runs
without asking in web chat and your private chats, never in a channel. Telegram groups get no outside
tools.

If you had switched a lookup to "run without asking" before three levels existed, it is carried over
as a Private lookup. One whose description changed since then asks you to confirm it again.

### The CRM

The CRM tools are named `crm_*` and the capability is `crm`. With no CRM connected, they are not
offered in a conversation and the agent says that none is connected. Changes to CRM records can be
approved by the installation's owner only.

To connect one, open **Settings → Connections**, **Twenty CRM**. Choose Twenty (the only CRM offered
so far), give its address and a key, press **Check**, then **Save**. Only the installation's owner can
do this. Agents with the `crm` capability get the key and restart; agents without it get nothing.
**Disconnect** takes it away again. Saving or disconnecting stops a People sync that reads the CRM
until you run and accept a new preview. Connecting a CRM is not on the tested path.

Below the address and key, **Fields and pipelines** says which of the CRM's fields Lares reads and
writes: the organisation number, "do not contact" and its reason, the outreach state and which value
means each state, and the deal field that splits your pipelines, with what each pipeline is for and
its won and lost stages. A field left as **Not used** switches that feature off. **Save choices**
restarts the agents that use the CRM.

Optional: back up agent definitions to a private Git repository. It is off by default; see
[definition backups](runbooks/definition-backups.md). It is not a server backup.

The installer prepares one private store for the configured owner and one shared store for the
organisation. Only that named owner initially has access to the shared store. Each has its own
working repository under `/srv/vault/private/<area-id>` or `/srv/vault/shared/<area-id>` and a
local bare repository under `/var/lib/lares-vault-git/<area-id>.git`. The portable inventory is
`/srv/lares/installation/vault-storage.json`; a `.pending.json` file means initialization has
not completed. Retrying the installer uses the same planned identities and preserves existing
notes and sharing. Foreign directories are never adopted. To bring an existing folder of notes
into these stores, use `lares vault import` (preview first); see the
[Vault import runbook](runbooks/vault-import.md).

These stores do not enable agent tools or mounts. `/srv/taste` stays in its existing location;
converting its existing writers is a separate step. No agent receives a mount of `/srv`.

### Connect optional services

Some services are optional. You connect them from the console, under **Settings → Connections**,
on the service's own page. Each one has an address and a key. Press **Check** first: for a new
connection it tests the address and key with one harmless call. **Save** becomes available once the
check passes with the values in the form. A saved key is never shown again; you can replace it. Only
the owner can change these settings.

Connectors on the console form:

- **Readability worker**: turns saved links into clean text for the digest. The tested install path
  in this guide does not include it yet, so on that path its form may not be there. It loads its key only when it starts, so when you
  replace a saved key, Check only shows that the service can be reached, and Save does not test the
  new key either; if it is wrong, the service refuses requests until you save the correct one. It
  cannot be disconnected, because it cannot run without its key.
- **Karakeep** (not on the tested path, see above): Check tests the key you typed. It can be
  disconnected.
- **OpenAI** and **Mistral** (not on the tested path): a key only, no address, for the model gateway.
  Check asks the service for its list of models. Saving or removing needs the server helper (section
  6) and restarts the gateway. **Remove key** is refused while a job uses it.

## 9. Backups and the restore drill

The installer refreshes the installed recovery programs and services without changing the backup
destination or timer enablement. Managed Vault snapshots include the complete working trees
(including untracked files), both local bare repositories, and the inventory. A missing store
refuses the backup, export or restore drill instead of silently leaving it out.

The base install does not switch backups on; `lares backups` does. Do not rely on the installation for data you need to keep until backups are
switched on and proven.

One command does it. Before you run it:

1. Install the tools on the server: `apt-get install -y restic age curl`.
2. Make an age key pair **on your own machine**, not on the server: `age-keygen -o lares-backup.key`.
   Keep the private key (the file) there and in a password manager. The server only ever gets the
   public line that starts with `age1`. The encrypted bundle of `/etc/lares` rides in each
   snapshot and only that private key opens it.
3. Decide where backups go: an SFTP host you control, an S3-compatible bucket, or a path on a
   second disk. Create an uptime check (period 1 day, grace 2 hours) at a service such as
   healthchecks.io and note its https address.

Then, as root:

```bash
lares backups
```

It asks four things: where backups go, the public age key, the uptime check address and, for an
S3 bucket, the path of a root-only file with the key pair (`AWS_ACCESS_KEY_ID=` and
`AWS_SECRET_ACCESS_KEY=` lines; keys are never typed on the command line). If there is no
repository password yet it makes one, shows it once, and waits until you type `saved`: keep a
copy in a password manager, because without it every backup is unreadable. For an unattended run
pass the answers as flags (`--repository`, `--age-recipient`, `--hc-url`, `--s3-credentials-file`,
`--password-file`, `--password-saved`) with `--yes`; `--help` lists them all and `--dry-run` shows
the plan without changing anything.

It refuses, changing nothing, when an answer is unsafe: a repository on this server's own disk
(unless you pass `--accept-same-machine`, which is a stopgap, not a backup), a password or key
inside the repository address, an age private key, a missing or placeholder uptime address, a
repository that exists but will not open with the password, or an existing
`/etc/lares/backup.env` that disagrees with your answers or has been edited by hand, an older
backup setup in `/etc/agent-box` (pass `--reconfigure` to replace either; the old file or unit is
kept beside the new one as `<name>.previous`), and password or credentials files that are not
owned by root or are readable by others. A repository on this server's own disk, when you accept
it, works but is reported as NOT off-site, never as Protected.
You can run it again safely; with the same answers it changes nothing. A re-run with only `--yes`
reuses the answers saved in `/etc/lares/backup.env`.

**When `lares update` says the backup scripts are older, run `lares backups --yes` once.** The backup scripts are copied into
`/opt/lares/` when backups are switched on, and an update does not replace them. When one of the
copies differs from the new release's, `lares update` finishes with a line like "the backup scripts
in /opt/lares are older than this release's: backup.sh ... They were left as they are". Running
`lares backups --yes` copies the new scripts and units into place (an old file is kept beside it as
`<name>.previous` where it is replaced) and then runs the backup, the restore rehearsal and the
check once more; add `--skip-first-run` if you do not want that.

At the end it runs a backup, a restore rehearsal and the daily check once, and prints
**Protected** only if all three passed. Protected means: a snapshot exists, a restore from it
worked, and the check read it back and reached your uptime address. If one fails it names which
and where to read why (`journalctl -u <unit>`). The console's **Backups** page shows the same state.

What the command does, for those who want to know:

- Copies `backup.sh`, `backup-verify.sh` and `restore-drill.sh` from the current release to `/opt/lares/` (mode 0750, root)
  and the six `lares-backup*` and `lares-restore-drill*` units to `/etc/systemd/system/`.
- Writes `/etc/lares/backup.env` (mode 0400) with `LARES_CURRENT_LAYOUT=1`, `RESTIC_REPOSITORY`,
  `RESTIC_PASSWORD_FILE`, `AGE_SECRETS_RECIPIENT`, `HC_URL` and, for S3, the key pair.
- Opens the restic repository, or creates it (`restic init`) only when restic says plainly that
  none exists there. A wrong password never creates a new one.
- Runs `systemctl daemon-reload` and enables the three timers.

The full description of the scripts is in
[`services/box/ops/README.md`](../services/box/ops/README.md).

### Restoring onto a new server

If the server is lost, the nightly snapshot brings the installation back onto a fresh one with
`restore.sh`. Each snapshot also carries two encrypted things only your age key opens: the
settings in `/etc/lares` and the agents' token folder `/srv/lares/secrets` (the sign-ins for each
chat door and outside tool). Restoring the token folder means you do not reconnect them one by
one. A server whose backups were switched on before this was added has no token folder in its
older snapshots; the first nightly backup after updating adds it.

You need: the repository address and password (`/etc/lares/backup.env` and
`/etc/lares/restic-password` are inside the bundle), your age private key file, and a fresh
Ubuntu server with the tools from section 1, plus `restic` (`apt-get install -y restic`). The age key never goes onto the new server.

1. **Switch the old server off** (power it down, or stop its services). Two live servers would both
   answer chat and both write to the same backup repository.
2. **Point DNS at the new server now**, before the install: change the domain's A record to the
   new server's address and wait until it resolves there. The installer in step 4 checks this and
   refuses to go on otherwise.
3. **On your own machine**, give restic the repository and the bucket keys. The repository
   address for an S3-compatible bucket is `s3:https://<endpoint>/<bucket>`; for an SFTP host it is
   `sftp:<user>@<host>:<path>`. Set these in your shell (the names restic reads), with your own
   values:

   ```bash
   export RESTIC_REPOSITORY='s3:https://<endpoint>/<bucket>'
   export AWS_ACCESS_KEY_ID='<bucket access key>'
   export AWS_SECRET_ACCESS_KEY='<bucket secret key>'
   export RESTIC_PASSWORD='<repository password>'
   ```

   Then `restic snapshots` should list your snapshots. Use `-r "$RESTIC_REPOSITORY"` as shown
   below, or leave the `-r` off. The repository password is the one you saved when you switched
   backups on. Do not write these values into a file on the new server.
4. **Still on your own machine**, decrypt the bundle and send only the files the new server needs. With
   `restic` and `age` installed locally and the repository reachable from your machine:

   ```bash
   restic -r <repository> dump <snapshot-id|latest> /var/backups/pg/secrets/agent-box-secrets.tar.age \
     | age -d -i lares-backup.key \
     | ssh root@<new-server> 'tar -C / -xf - etc/lares/installation.env etc/lares/console-oauth.env \
         etc/lares/backup.env etc/lares/restic-password etc/lares/secrets srv/lares/secrets'
   ```

   Send exactly those paths. Never `keeper.json` or `keeper.env`: they name the old server's image
   versions. (With `RESTIC_PASSWORD` set, `restic dump` does not ask; for `latest` add
   `--tag nightly`.)
5. **On the new server**, download `get-lares.sh` (section 2) and install the same release or a
   newer one, rc.12 or later. It reuses the files you just sent, so the database comes up with the
   old password:

   ```bash
   bash get-lares.sh --release <release-name> --yes
   ```

6. **Restore**, as root, with the `lares` command that step 5 installed. `--dry-run` first reads
   the snapshot and checks everything without changing the server:

   ```bash
   lares restore --snapshot latest --dry-run
   lares restore --snapshot latest
   ```

   It asks you to confirm the old server is off (for an unattended run pass
   `--yes --old-server-stopped`). It refuses, changing nothing, unless this server is a fresh
   install: no agents, no conversations, no agent running. It also refuses a snapshot written by a
   newer release than the one installed here, a snapshot with an unsafe database name or no main database,
   too little free disk, a missing token folder, and a restored address that differs from the one
   the server was installed with (restoring to a different address is not possible yet).
   Each agent's store in the snapshot is checked the same way: one written by this release is
   restored as it is; one written by the release before it is restored and then upgraded with the
   same steps `lares update` runs; anything else (a newer or unknown layout) is refused, changing
   nothing. The agent stores are restored and upgraded first, and each store's permissions are
   checked and, when they fail, repaired. If an upgrade fails, the restore
   stops before the main database, the Vault and the folders are replaced, the services stay
   stopped, and running the same restore command again starts the agent stores over from the
   backup. With `--snapshot latest`, the restore looks up the newest nightly snapshot once and
   names it by its id; run again with that id, so that a snapshot written in between is not used.
   It also refuses, changing nothing, while an agent store step from an earlier attempt is still
   running, and says how to wait for it or stop it.
   Vault inventory, stored ownership and both repositories are checked against a temporary
   restoration of the snapshot database before the target changes. A fresh install's exact,
   untouched marker-only stores may be moved into private restore staging; notes, extra refs,
   or mismatched identities refuse this preparation. If restoration then fails, staging is
   retained and services stay stopped. Older snapshots must have no Vault metadata or stores.
7. **Do what it prints**, in order. The list below is what `restore.sh` prints; steps that do not
   apply to your snapshot are left out of its list and the numbers shift:
   1. Google, once per organisation: add `GOOGLE_CLIENT_ID_<ORG>` and `GOOGLE_CLIENT_SECRET_<ORG>`
      to `/etc/lares/console-oauth.env` if they are not already there, then run
      `python3 /opt/lares/current/services/box/ops/configure-google-keeper.py --org <org>`, then run
      `bash /opt/lares/current/services/box/ops/install.sh --yes --release /opt/lares/current/release.json` so the keeper
      gets those files mounted (a plain restart does not).
   2. Point DNS for your domain at this server. You already did in step 2; check it still holds.
   3. Only when the snapshot held a deadline calendar: run the installer again with the same
      release so it mounts the calendar:
      `bash get-lares.sh --release <release-name> --yes`.
   4. Sign in to the console and open each agent.
   5. Model gateway keys: nothing to do when every agent's key file came back with the token
      folder. For an agent without one, `restore.sh` prints the two
      `rotate-restored-gateway-key.py --agent <name>` commands (a check, then `--execute`) to run
      before applying that agent.
   6. Apply each agent once: press "Start agent (applies saved definition)" when it is stopped, or
      "Apply connection changes (restarts agent)" when the console offers that instead.
   7. Only when an agent has a Telegram door: Telegram remembers the old server's address. After
      the agent is applied, open it in the console, go to its Telegram door and press "Register
      Telegram webhook" once. (A new connection registers it by itself; a restore is the one case
      where you press it.)
   8. Only when `backup.env` names retained file volumes: copying those back is still a manual job.
   9. Check: sign in, send one chat message to an agent and read the reply, and open the
      **Backups** page to confirm the next backup is scheduled (run `lares backups` again if it is not).

The agents' model keys come back with the token folder, so the old key-repair helper is only
printed for an agent whose key file is missing. If a step fails after the restore has begun, the
server is no longer fresh: rebuild a clean server and start again (the backup repository is never
written to by a restore).

If restore reports that a temporary client or its cleanup could not be verified, leave the
retained restore evidence and any identified container in place. Do not retry the restore or remove
that evidence by hand; have an operator review the server before choosing a recovery action.

This path has been tested with stand-ins only. Treat the first real restore as a rehearsal:
do it on a spare server before you need it.

If you have no backup, or only want your agents and not the whole installation, copy the agent
folders across and use `lares agent import` instead (section 6, "Bring your existing agents").
A restore replaces everything and refuses a server that already has an agent; the import adds
agents to a server that is already running.

To take everything with you, `/opt/lares/current/services/box/ops/export.sh` writes one archive; the runbook explains
how to check it before relying on it.

## 10. Upgrading

Updates are dated releases, each with release notes that list what breaks and how to fix it
([ADR-0021](decisions/0021-releases-and-upgrades.md)). Read the notes for the release first,
for example [rc.11](releases/rc.11-notes.md). The `lares update` command works from rc.12 on; a
server installed before rc.12 switches over once (see the [rc.12 notes](releases/rc.12-notes.md#switching-a-server-installed-before-rc12)).
To move to a release, as root, with its full name from the `releases/` folder (section 2):

```bash
lares update --release <release-name>
```

It downloads that release and its engine image, then runs the update: it checks that last night's
backup was verified, takes a backup, records which images were running, and pulls the new ones by
digest. Then it runs the installer once more in repair mode, so the keeper and its settings
update too. Only when both worked does it make the new release the current one and print
"now on <release-name>". If either step stops, the server stays marked as the old release and you
can run the same command again. Switch on backups (section 9) before your first update; without a
verified backup the update refuses.

When the new release is current, the same command restarts each running agent once, onto the new
release's software, so there is no separate step to run. If one agent does not come back, the update
names it and how to start it again, the other agents are not held back, and `sudo lares agent
refresh` retries them all. Last it removes the images of older releases from the server, keeping the
release now running and the one before it (so a rollback stays possible), never an image a container
uses, and never an image no release names. It says how much disk space that freed.

Before it fetches anything, the update removes the images of releases older than the one now
running (never an image a container uses). It then checks that the new release's images fit: it
needs about 10 GiB free (`LARES_UPDATE_MIN_FREE_MB` changes the number), and the 20 GiB
fresh-install rule is not applied again. If the room is still missing it stops before changing
anything, says how much it needs and how much is free, and leaves the server on the running
release. So plan for the 20 GiB install minimum plus this room for a box that keeps two releases.

The repair step refreshes the installed backup programs, helpers and service units before new
Vault stores are initialized. Existing backup settings and enabled timers are preserved; a
missing destination still leaves backups off (section 9).

An update from rc.12 or earlier is refused before anything changes: install fresh on a new server
and bring agents and notes across with `lares agent import` and `lares vault import`
([the steps](releases/rc.14-notes.md#moving-from-rc12-or-earlier)).

**Rolling back.** To put the previous images back, run `lares rollback` (add `--dry-run` to see
what it would do). It reads the record of the last update, shows what it would put back and what
it would not, asks, writes the previous digests into the compose file, pulls and starts them, and
then points `/opt/lares/current` back at the earlier release. It goes back **one level only**,
to the release called `previous`; it refuses to run a second time, and there is no way to name an
older release. It does **not** undo database changes: it runs no migration in either direction,
and it names the backup that was taken before the update. To go back past a database change,
restore that backup. If the keeper renders an agent's compose file from its own configuration,
the keeper's configured image comes back the next time it applies the agent, so change that
configuration too.

**Looking at the database.** `sudo lares db` opens a read-only view of the installation's database for
operators and agents. It signs in as a login that reads named non-secret columns (outside
connections, their custody history without any sealed value, approvals, update and backup history,
the keeper's action log without its inputs) and can change nothing. It sees no token, key or
refresh material. Each run sets a random password that lasts at most an hour and is cleared when you
leave. Your psql runs in a container that holds no operator secret, and only one session can be open at a time. Give it psql options to run one query: `sudo lares db -c "SELECT slug, state FROM outside_connectors"`.
A server gets this login with its next `lares update`; `lares doctor` has a line that checks it.

**Disk space.** An optional `disk-guard` timer can report root-disk usage to an uptime monitor;
`install.sh` does not install it (see [`services/box/ops/README.md`](../services/box/ops/README.md#disk-guard-optional)).
The backup and restore checks need free disk too: keep some room.

## Getting help

Lares is a tested path, not supported software. There is no promised response time. Where to ask
and how to report problems is in the [README](../README.md#help). Once a chief of staff runs, you
can also say "report this" to it in web chat or in a direct message: it drafts a public GitHub issue
and gives you a link. You read it and submit it yourself; nothing is sent for you. The **Open alpha**
marker in the console's sidebar opens a page on what to expect. If you get stuck anywhere in
this guide, a note saying where is the most useful thing you can send.
