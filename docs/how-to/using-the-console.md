# Using the console

The console is the web page at your installation's domain. Sign in with your explicitly linked
Google or configured Microsoft 365 work identity. This is a tour of the owner screens, in the order
of the menus. Installing is in [`install.md`](../install.md).

The menu on the left holds **Home**, **Chat**, **Reviews** and **Activity** (with the tabs
**Permission checks** and **Alerts**). At the foot are your name with a gear that opens
**Settings**, **Appearance** and **Sign out**. Settings has its own menu:

- **You**: Profile, Your accounts, Account.
- **Your agent**: Personality, Writing style, Memory, Knowledge, and under "What it does"
  Deadlines and Meetings.
- **Connections**.
- **Business**: General, Members, Brands.
- **Advanced** (folded until you click it): Models and keys, Business data and CRM, Quiet hours and
  delivery, Alert routing, Backups, Updates.

Knowledge and Brands are greyed out with a "Coming" tag; they are not built yet. Under the Lares
mark, the **Open alpha** badge opens a short page on who Lares is for, what to expect and how to
report a problem.

## Signing in and out

The sign-in page offers **Continue with Google** and **Continue with Microsoft 365 work
account**. Microsoft requires the owner to configure an organisational tenant and client first.
Sign-in requests identity only; it does not connect a mailbox or calendar. Email/password and
email-link sign-in remain unavailable.

**Sign out**, at the foot of the menu, revokes the current server session before returning to the sign-in
page. **Sign out everywhere** on **Account** revokes all your sessions. An unavailable
membership store refuses access and reports an unavailable state; it does not pretend you are
signed out. First sign-in on a fresh installation uses the discovery and fresh-callback steps in
the [install guide](../install.md#6-first-start-and-checking-it-worked). Existing installations do
not use this first-owner bootstrap; recovery needs separate review. The old email allow-list is
not admission authority. See
[member admission](../member-authority.md#first-owner-setup-on-fresh-installations).

## Home

Your agent with a "What's on your mind?" box that starts a chat, **Waiting for you** (approvals an
agent is waiting for, with a link to **Reviews**), **Alerts** (work that failed, with a link to all
alerts) and greyed "Coming soon" tiles. When an agent cannot be chatted with, **Agents that need a
look** says which one and why.

## Reviews

Every approval an agent is waiting for, from every conversation, with everything it would do.
Decide here or in the place it was asked (web chat, Slack, Telegram). A Telegram card too long for
one message links here. You only see items for agents you own. If an agent could not be read, the
page says why (did not answer in time, refused the console's request, could not be reached,
returned an error) rather than hiding it.

## Chat

**Chat** talks to an agent in the browser. Web chat is the one door every agent has.

Above the chat, **messages the agent left for you** appear: a brief, a nudge, a notice, or a
request that needs your approval. Each has **Reply** (opens a new chat with the message already in
the box, ready to send) and **Mark as read**, and there is **Mark all as read**. Older read messages
sit under "Earlier messages". A dot beside Chat in the menu shows while something is unread.
The page looks for new messages when it opens and about every 30 seconds while the tab is visible
(the dot every 60); nothing is pushed.

A message that asks the agent to do something (a track routing proposal, an outreach reply, a
meeting follow-up to send) arrives as the facts plus a Reply. The approval card then appears in
that chat, and in **Reviews**. Meeting follow-ups routed to web chat are never sent
automatically for this reason.

If something is broken, say "report this" in web chat or in a direct message. The agent drafts a
public GitHub issue and shows you the exact text and one pre-filled link. Nothing is sent: you read
it, open the link and submit it yourself.

## Personality

This is where your agents are. With one agent it opens that agent's page directly; with more it
shows the list. **Create agent** is on the list (pick a role, name it, write its duties and
personality, choose what it may touch; the keeper saves the definition and starts it). A fresh
installation starts with a limit of 1 agent as a conservative setting, not a measurement of this
server’s capacity. The limit is on **Settings → Advanced → Models and keys**, with a separate rough
RAM estimate: about 2.5 GiB for Lares, 2 GiB kept free, and 1.5 GiB per agent. Only the installation
owner can change it; review that estimate first. Several agents of one person share that person's
one monthly spending limit.

An agent's page has four tabs and two buttons, **Chat** and **Edit agent**:

- **Overview**: who it is and its state.
- **Access**: what it may touch, grouped as reads, acts without asking, and you decide. Locked
  outside-tool descriptions are accepted here
  ([`outside-tool-tokens.md`](../runbooks/outside-tool-tokens.md)). The owner also sets who may use
  or edit the agent here, and its **Own model key**: chats with the agent are then paid for with
  that key instead of the installation's. The key is not tested. For a chief of staff the tab also
  holds **Mailbox**: which of your Google accounts it sorts mail and writes reply drafts in.
  Choose the account under "Works on"; only the agent's owner can. If you disconnect or reconnect
  the account, the line says "Mailbox paused" and why; press **Confirm** after a reconnect, or
  choose again. Connect the account first on **Your accounts** (or with **Connect Google** on this
  line), using the permission that starts with "Read mailbox, calendar and Drive files, write
  drafts". Below it, the **Sending** row lets the agent's owner send e-mail and calendar invites:
  **Turn sending on** (off by default), then **Reconnect to allow sending** if Google has not given
  that permission yet. Every e-mail and every invite still gets its own approval card with the exact
  recipient and text. Choosing another account turns sending off again.
- **Schedules**: the recurring work it does, each with a sentence saying what it does and when,
  and **Where messages go** (below).
- **Activity**: recent permission checks for this agent.

**Edit agent** changes the definition. It also holds **Connect doors**: Slack, Telegram and, for
the chief of staff, the e-mail door
([`install.md`, section 8](../install.md#8-doors-outside-tools-and-integrations)). Changes to
doors and credentials reach the running agent when you press **Apply connection changes**; that
restarts the agent for about a minute. So does a change of role, personal accounts or, where
spending is set up, model. Every other change needs no restart. Instructions, personality, language and outside tools reach the agent at its next conversation; schedules and where messages go, the next time a schedule runs. The description is a label; the agent does not read it. Saving a
that changes what the agent may use ends its open web chats, and any approval waiting in them. A
change only to how it talks (name shown, description, language, duties, personality, schedules,
where messages go) keeps them. For a running agent the page says which before you save. One limit:
after such a change, an approved outside-tool call is refused until that tool's token is connected
again. A restart saves the agent's log first and waits up to two minutes for a reply to finish. A
Slack or Telegram conversation uses a changed model from its next turn; a web chat keeps the model
it started with.

For a chief of staff, each door that reads "Connected" has **Send a test brief to Slack** (or
Telegram): the agent writes this morning's brief now and sends it there, starting with "Test brief",
within about two minutes. The line below the button says "Sent to Telegram at 10:42", or why it was
not sent. It costs about one normal brief from your own monthly limit, ignores quiet hours and
do-not-disturb because you asked, and never counts as the day's brief. It is refused when the agent
is not running, the door is not connected, the agent is shared, the morning brief is off, a test is
already on its way, or after ten in a day. On the tested path, the real-install check presses it
once for Slack and once for Telegram (stand-ins for both apps) and sees each brief arrive in its
chat and charged to you as an owner job.

### Where messages go

On the Schedules tab. A grid with one row per kind of message the agent starts by itself (morning
brief, evening brief, weekly summary, nudges, deadlines, proposals, email triage, meeting
follow-up, outreach replies, track routing, digest, reminders) and one column per door (web chat,
Slack, Telegram). Number the doors 1st, 2nd and 3rd for each row. The message tries them in that
order, skipping any door that is not connected, and **web chat is always the last resort**, so
nothing is dropped. A door that is switched off is labelled "(switched off)". Rows you have not
saved are filled in with what happens today and marked "today"; **Save** writes every row, and it
applies the next time that message is sent. A chief of staff made in the console starts with every
row on web chat and switches to its first connected chat app by itself ("Briefs and other messages now go to
Telegram first"); after that, only you change the grid.

When a message went somewhere other than you asked, the page says so ("Morning brief went to web
chat: Telegram is not connected"), and so does the list of decisions on **Quiet hours and
delivery**. The sentence goes away when the latest message of that kind went where asked.

## Writing style

One card per mailbox describing how you write, learned from that mailbox's Sent mail; your edits
always win. A mailbox with an empty card uses the **Shared defaults** card. **Re-learn from Sent
mail** runs the learning again. **Learn settings** limits how far back it reads and how many
messages it checks, and an example e-mail can be unticked to exclude it from style matching (it
stays stored). A new proposal from learning is shown for you to accept.

## Slack channels

Mention a chief of staff in a Slack channel it was invited to. Once you have mentioned it there,
anyone else in that channel can ask it too, by mentioning it, and you pay for those answers within
your monthly limit. They get general knowledge, the public Lares pages, public transport and outside
tools set as Public lookup. What they say is stored and never learned from. A creative agent never
answers other people. On **Settings → Connections → Slack**, **Channels** lists where you have
mentioned an agent (by channel id when no name is known), each with **Others may ask here**, on by
default. Switched off, other people get no answer in that channel. Only the installation's owner
sees the list. Details and how to export or erase such a person are in the
[install guide](../install.md#8-doors-outside-tools-and-integrations).

## Your accounts

The Google and Microsoft work accounts you connected, each with the agents that use it. Connect
a Google account here (the install guide's section 8, under "E-mail", says what the installation
needs first). An account you connect stays yours: an agent works on it only when you choose it on
that agent's page. Older mailbox connections from an earlier way of connecting mail are listed
for the owner, who can remove them. Details:
[`services/console/docs/integrations-and-accounts.md`](../../services/console/docs/integrations-and-accounts.md).

## Connections

One list of the services your agents read from or act in, with a search box. Each row shows
**Connect**, **Connected** or a status word, and its name opens its details. The last row, **Add a
custom connection** (marked MCP), adds a tool server from outside Lares. Only the owner connects or
changes them.

Readability, Karakeep and **Twenty CRM** are connected on their own pages with an address and a key:
press **Check**, then **Save** (Karakeep and the CRM are not on the tested path). **OpenAI** and
**Mistral** take a key only, for the model gateway Lares runs; with a key saved, a job can be moved
to that service on **Models and keys**. **Remove key** is refused while a job uses it. A saved key
is never shown again. The CRM page also asks **Which one**; Twenty is the only choice so far. Saving
or disconnecting the CRM stops a People sync that reads it until you accept a new preview. With no
CRM connected, the CRM tools are not offered and the agent says so. Saving an OpenAI or Mistral key,
like changing a model on **Models and keys**, goes through a small helper on the server that you turn
on once; see [Turn on the server helper](../install.md#turn-on-the-server-helper).

Below the CRM's address and key, **Fields and pipelines** says which of the CRM's fields Lares reads
and writes: the organisation number, "do not contact" and its reason, the outreach state and which
value means each state, and the deal field that splits your pipelines, each with a line on what it
is for and its won and lost stages. A field left as **Not used** switches that feature off. **Save
choices** restarts the agents that use the CRM.

The **Notion** page is about the connection only: agents read and write the pages and databases you
share with it. One sentence at the top says where things stand ("Notion is not connected yet",
"Notion is connected; <agents> may use it", or that your server cannot reach Notion and what to do),
and it updates by itself while a key is being switched. Below it, in the order you set them up:

1. **Connect**: paste the **Notion key** and choose **Save and check**. One line answers: Lares
   reached Notion with this key, Notion refused the key, or your server could not reach Notion. The
   check shows the key is valid, not which pages it can read. The new key is kept apart from the one
   in use until you choose **Start using this key**, which asks once and names the agents that
   restart; if the switch fails, Lares goes back to the previous key by itself. **Remove this new
   key** drops a key you have not started; **Stop using Notion in Lares** takes the key out of Lares
   (it still works in Notion until you delete the connection there). In Notion, share each page or
   database an agent should use (the three dots, then Connections).
2. **Which agents may use Notion**: shown once the key is in use. One switch per chief-of-staff
   agent; switching asks once and restarts that agent for a moment.

**Clipping** and **People sync** sit below, folded until both steps are done, each with a line that
says how it last went. The document sync and the Notion proposals show only when there is something
in them: they belong to a sync service a standard install does not run. Only the owner can change
any of it.

- **People sync**: meeting attendees and People records, once an hour. It is off until you switch
  it on, run a preview that shows what it would do, and accept it. If you change CRM, the old
  People pages are kept and marked **(previous CRM)**, and a new person with the same email takes
  the page over. See "The Notion sync (optional)" in the install guide.

## Outside tools

Tools from servers outside Lares appear in **Connections**. To add one, choose **Add a custom
connection**, give it a name and the server's address, then give agents access on its page. Each
tool has a level, confirmed when you press **Give access** and changed later in the tool's menu, by
the installation's owner only:

- **Public lookup**: runs without asking, in web chat, private chats and Slack channels. Anyone who
  can talk to the agent may see what it finds.
- **Private lookup**: runs without asking in web chat and your private chats. Never in a channel.
- **Changes something**: asks you with a card in web chat. It is not offered in Slack or Telegram
  chats or in channels, unless you let it run without asking in the connector page's **Danger zone**;
  then it also runs in your private Slack and Telegram chats.

A tool still asks, or is refused in a chat app, when the conversation has just read text from
outside; some lookups may follow another lookup on the same connection. Telegram groups get no
outside tools. If a server changes a tool's description, its level is cleared until you review it
again. See [`outside-tool-tokens.md`](../runbooks/outside-tool-tokens.md).

## Deadlines

The standing calendar of deadlines and renewals: what is **Open** (with days left, source,
reminder step and consequence; **Done** and **Dismiss** each ask for a reason), **Candidates** the
mail scanner spotted but has not turned into a row, and the last 20 closed. **Add a deadline** adds
one at a time. A section below holds the **Reminders** switch and, with a standing yearly calendar
file, **Add the year's legal deadlines**
([`install.md`, section 7](../install.md#7-the-console-and-the-deadline-calendar-file)). Nothing
here calls an authority; every date is confirmed by a human.

## Meetings

Two sections.

1. **Where your meeting notes come from.** A choice among the sources you have connected; in this
   version the one source is a Notion meetings database. Paste the database's link from Notion
   (Share, then Copy link) and choose **Find database**: the chief of staff looks it up in Notion
   and shows what it found, and **Use this database** saves it. Saving restarts the agents that read
   it. Owner only. Connections are made in **Connections**, never here: the page links there.
   See the install guide, "Meetings and Notion".
2. **Follow-ups.** A line that says how the follow-ups last went: when they last checked the notes,
   what was sent, what waits for your approval or for a meeting summary, or why they did not run.
   Below it, the recurring meeting series an agent may send the follow-up e-mail for without asking
   first. Revoking a series does not delete its history; it goes back to needing your approval. You
   switch a series on by asking the agent.

## Memory

Places, music and preferences your agents can draw on, stored on this installation. The console
writes them and agents read them; nothing syncs by itself. Import a Google Maps list (the CSV from
Google Takeout) or paste a list; importing the same list again updates its entries. "Maintain saved
places" fills in city and country from coordinates (offline), sets a list's country and checks pins
against their source links.

## Activity

Two tabs.

### Permission checks

The decisions made about what your agents may do, newest first, with a filter by agent name. It
records permission decisions, not completed work; that is in the original conversation.

### Alerts

Recent alerts, events and reports from your services, filterable by severity, kind, state and
project. A button leads to **Alert routing**.

## Members

Who can sign in to this installation, and the invitations that are still open. The designated
existing owner can create one-use invitations, revoke an open invitation, remove another member's
access or sign out their sessions. Deliver invitation links privately.

There are three levels. The **owner** is the person who set up the installation and sees every
page. An **admin** sees the agents and can use the shared pages (connections, activity, quiet hours
and delivery, alert routing), but cannot create or edit an agent, set up an agent's chat app, answer
an approval, let a tool run without asking, or open **General**, **Members**, **Models and keys**,
**Business data and CRM**, **Backups** or **Updates**. A **member** sees only **Chat**, **Your
accounts** and **Account**. The owner
switches a person between Admin and Member on this page, and can also invite someone directly as
an admin. People invited with limited access, or as an owner, have no such choice. A change takes
effect the next time that person opens a page. Giving a second person the
owner role does not make them the owner here: they use the console as a member.

## General

**Business name**, **Logo** and **Language** are listed as "Not available yet". The **time zone** is
shown read-only. Below are two blocks of agent settings, **Digest** (where saved articles are filed,
Slack target) and **Telegram** (bot username), and the **Console address**.

## Models and keys

Under Advanced, owner only. **Models** shows the gateway's address, whether it answers and, for
each job, which model serves it and which agents use it. Opening the page makes no paid request.

With the gateway Lares runs, and the
[server helper turned on](../install.md#turn-on-the-server-helper), you can change the model for **Writer**, **Utility** and **Gate** to
one from Anthropic, OpenAI or Mistral, when that service has a saved key (see **Connections**).
Choose a model and press **Save**; your agents pause for about a minute. A model Lares has not tested
for that job says so: switch back if replies break. If Lares has no price for the model, the page
asks for its price in US dollars per million tokens, or lets you tick **Don't count spending for
this job**: that job can then spend without any limit. **Brain** is shown but cannot be changed
here. With your own gateway, your gateway decides the models and nothing can be changed here.

**Agent keys** says for each agent whether it uses its own key or the installation's. An agent's own
key is set on its page, on the **Access** tab; the installation's main AI key is replaced on the
server with `lares provider-key set`. The memory search key cannot be replaced from the console or
with a command. **Limits** holds the agent limit.

## Business data and CRM

Under Advanced, owner only. Where your customer and business records come from, such as commercial
brands and authority sender domains. Which CRM fields and pipelines Lares uses is chosen on the
CRM's connection page, not here. A list setting is edited as one box per value, with Add and Remove.
Saving restarts the agents that read the value, and each setting says whether it was
saved here or still comes from the installation file. See the install guide, "Business data and other
agent settings". Changes to CRM records can be approved by the installation owner only.

## Profile and Updates

**Profile** lists your name, what the agent calls you, and the agent's name and picture; all are "Not
available yet" there. **Updates** says "Coming soon".

## Quiet hours and delivery

The one gate every unprompted message passes
([ADR-0014](../decisions/0014-proactivity-contract.md)). The page opens with **Do not disturb**,
**Quiet hours** and **Morning and evening brief**; the rest is folded under **Advanced: other hours,
limits and what the agents decided**.

- **Do not disturb**, for every agent or one agent: nothing starts at all, including reminders
  you set yourself.
- **Quiet hours**, per door, on your clock (the installer takes it from the server's time zone).
  The default is 21:00 to 07:00. The window can move but must stay at least 8 hours long. A
  reminder you set yourself still arrives inside quiet hours; anything the world caused waits until
  the window ends. This card also sets the language of the briefs. Briefs, drafts and the agent form
  offer English, Norwegian, Swedish, Danish, Finnish, German, French and Spanish. Writing-style
  notes exist for English and Norwegian only.
- **Morning and evening brief**: the hour each brief arrives. Under Advanced, **Other times the
  agents speak** has the hours for the digest, pipeline suggestions and the weekly summary. A change is picked up within about five minutes. A brief can go out any time in the first 30
  minutes of its hour, once a day. Moving a brief's hour after today's has gone out does not send a
  second one. With no Google account connected, or on an agent shared with someone else, no brief is
  sent and you get one plain message saying why, once.
- **Brief hours cannot sit inside quiet hours.** Saving a brief hour, a door's quiet hours or a
  routing is refused when a brief would fall inside the quiet window of the door it goes to,
  because it would be held back every day. The page says which brief, which hour and which window,
  and offers the two fixes: choose an hour outside quiet hours, or change where it goes. A routing
  save only checks the kinds it changes.
- **Limits**: the most you can be interrupted in one day (defaults 20 events and 3 escalations
  per door, 30 in total). Lower them freely; those numbers are the highest they can go.
- **Today** and **Last 50 decisions**: what was sent, held back (dropped for good) or is waiting
  (deferred), with the reason. A message held back is recorded, never lost.

## Alert routing

Where alerts are sent and what each one means. **Delivery** turns a whole destination on or off.
**Catalogue** opens the plain sentence shown with each kind of alert: what it means and what to do
next. **Advanced** edits the rules that decide which Slack channel each alert goes to; a mistake is
refused when you save.

## Backups

A read-only record: **Protected** (last night's backup was verified and a restore from it was
rehearsed within the last 45 days), **Unproven** (verified, but no restore ever rehearsed) or
**Not protected**, with the checks behind it: the nightly backup check and the monthly restore
test. It runs nothing itself. Switching backups on is
[`lares backups`](../install.md#9-backups-and-the-restore-drill).

## Account

**Account** shows who you are signed in as, your role, and the **Sign out** and **Sign out
everywhere** buttons. A fold, **Advanced: look up what a connected outside tool can do**, asks a
saved connection for its tool descriptions; it turns nothing on and runs nothing. **Appearance**, at the foot of the menu, switches the console between light,
dark and following your device.
