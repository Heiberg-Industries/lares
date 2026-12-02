# Connections and accounts (console)

The **Your accounts** page (`/settings/your-accounts`) lets every admitted member connect, reconnect
and disconnect their own personal Google or Microsoft work accounts. The installation-wide **Integrations** page
(`/settings/connections`) remains owner-only. The owner's older mailbox list on **Your accounts** includes only the
configured owner principal's unassociated credentials, never other members' associated personal accounts.

## Personal Google consent

Google data consent is separate from console sign-in. Configure `GOOGLE_CLIENT_ID_<ORG>` and
`GOOGLE_CLIENT_SECRET_<ORG>` through the existing secret-file or environment settings, and register
`https://<console-host>/api/accounts/google/callback` on that data client. The console login client
and its `/api/auth/callback` address are not used for data consent. `GOOGLE_ORG_DOMAINS` or
`GOOGLE_DEFAULT_ORG` selects the configured client; a typed email is only a client-selection/login
hint, never a member identity. Organisation suffixes use letters and digits, for example `EXAMPLE`.

The maintained OIDC client verifies issuer, subject, audience, nonce and signature from the same
consent grant. An encrypted, ten-minute HttpOnly flow cookie binds the current member and opaque
session, selected data client, PKCE, state and reconnect ticket. A new start overwrites that cookie;
every terminal callback clears it. State in a URL alone cannot complete a flow. Returned scopes
must include `openid`, `gmail.readonly`, `gmail.compose`, `calendar.readonly`, `calendar.events`
and `drive.readonly` (the data scopes use their full Google API URLs). Missing actual scope evidence
or a missing refresh token refuses the consent; requested scopes are not treated as granted scopes.

The "read + drafts" permission is the one an agent's chosen mailbox needs. It asks for read access to
mail and calendar, permission to write drafts (never to send), and read-only access to Drive files, so
the agent can open a Google Docs, Sheets or Slides link it is sent. An account connected with "read +
drafts" before Drive was added keeps working for mail and drafts; opening a Google document says
"To read Google Docs, reconnect Google on Your accounts" until it is reconnected. The agent never
writes to Drive.

The same permission also lets the agent add, change and delete calendar events (the `calendar.events`
permission). Every one of those still needs your tap on Approve in chat before anything happens, and
only on the chosen mailbox's calendar. An account connected with "read + drafts" before this was added
keeps working for mail, drafts and Drive; adding or changing an event says "To add calendar events,
reconnect Google on Your accounts" until it is reconnected. Sending mail stays refused.

The same verified grant reads Gmail's own profile (`userId: "me"`) and the current primary calendar
(`calendarId: "primary"`, primary flag and owner access required). The mailbox binding's opaque
external ID is the verified Google subject; its address is display metadata. An account-aware Gmail
adapter must always target `me` under that exact associated credential, never use a form field,
display address or mailbox external ID as a Gmail target override. Calendar uses the verified
primary calendar's exact provider ID. Google documents the primary lookup and ownership fields in
[CalendarList.get](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList/get)
and the [CalendarList resource](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList).

Account metadata, fresh encrypted credentials, exact custody association and verified resource
bindings commit together. Reconnect requires the same provider subject and a current account,
generation and lifecycle revision. It updates the exact associated custody row even when the
provider's mailbox label/address changes; a collision rolls the transaction back. Existing resource
IDs are preserved. If a new consent no longer verifies an existing resource of the same kind, the
whole reconnect is refused, retaining the last account, token and bindings. A future explicit
resource-replacement lifecycle is needed for that case.

Disconnect changes the account's lifecycle status and invalidates its generation. It does not
revoke the grant at Google: use Google's third-party access settings separately. Associated
credentials remain permanently excluded from legacy credential readers/writers and legacy
removal, including revoked, failed and reconsent accounts. A default/list legacy read that matches
any associated row refuses the ambiguous selection rather than falling back to an older token.
Unassociated legacy credentials retain their old behavior. No email match automatically adopts
stored credentials or changes the installed owner configuration.

## Personal Microsoft work consent

Data consent uses one explicitly configured work tenant and one installation-owned data client.
Configure `MICROSOFT_TENANT_ID_DATA_FILE`, `MICROSOFT_CLIENT_ID_DATA_FILE` and
`MICROSOFT_CLIENT_SECRET_DATA_FILE` to mounted installation-local files (the corresponding bare
settings are also accepted by the existing file-first reader). Neutral suggested file names are
`microsoft-data-tenant-id`, `microsoft-data-client-id`, `microsoft-data-client-secret`.
These are separate from the `*_CONSOLE` sign-in client. Register
`https://<console-host>/api/accounts/microsoft/callback` on the DATA client. The fixed tenant must be
an organisational UUID; common, organisations-wide and consumer authorities are refused.
The internal custody alias `microsoft` is server-owned client configuration, never a member's
organisation claim or an email-domain rule. A later runtime adapter must compare stored issuer and
tenant against current data-client configuration before resolving credentials.

This slice requests `openid offline_access User.Read Mail.Read Calendars.Read`, with no send or
write permission. The returned grant must contain the three Graph read permissions, a refresh
token and a signature/audience/issuer/nonce-validated ID token. The encrypted consent cookie also
binds provider, tenant and client, and a Google cookie cannot complete Microsoft consent or vice
versa. The exact opaque console session is locked and rechecked inside the final account/token
transaction, including after asynchronous provider calls. Existing account/resource lifecycle
checks also apply to reconnect; a different account or changed resources refuses the transaction.

Microsoft account identity is the fixed tenant issuer, tenant UUID and validated `oid` object ID.
The client-scoped sign-in `sub` and all addresses are never account identity or member-linking
proof. The same delegated grant reads [`/me`](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0)
and requires its object ID to equal `oid` with `userType: Member`, then reads
[`/me/mailFolders/inbox`](https://learn.microsoft.com/en-us/graph/api/mailfolder-get?view=graph-rest-1.0)
to verify an actual available own mailbox, and
[`/me/calendar`](https://learn.microsoft.com/en-us/graph/api/calendar-get?view=graph-rest-1.0)
for the signed-in user's default calendar. A stable ID and default flag are required. The trusted
`/me` path establishes which account is targeted; the calendar owner's email is not ownership
proof. Mailbox binding uses the object ID and calendar binding uses the returned calendar ID.
The three reads share a fifteen-second deadline; SDK telemetry, retry and redirect middleware are excluded. No arbitrary user, mailbox or calendar path is accepted. Consumer/personal Outlook, guest accounts
and shared mailboxes are unavailable. A missing mailbox, refused scopes or tenant admin consent
requirement fails closed with neutral UI text; no raw Graph response reaches the page.

Credentials use the existing encrypted custody and remain permanently quarantined from legacy
credential lookup. Disconnect invalidates local account access; the member revokes the external
Microsoft grant in their account settings separately. No MSAL cache, refresh execution, runtime
mount, Graph tool or write action is added here. The UI truthfully reports agent use pending
integration. The committed opt-in probe `tests/live/microsoft-account-consent.live.mts` exercises
actual consent and all three read-only provider response checks without storing credentials.
It has **not been run**: controlled tenant/account acceptance is deferred to the first technical
user's guided pilot. Offline tests do not establish provider acceptance.

## Current integration boundary and manual verification

The UI reports **consent saved; agent use pending integration**. Saving consent does not connect an
agent door or prove provider-backed runtime use. New managed-agent mailbox setup is unavailable
until its account-aware runtime adapter is integrated; its old route refuses before provider work.
Legacy selected mailboxes retain their existing exact principal/org/mailbox and door-incarnation
checks, and cannot select newly associated personal credentials.

`services/console/tests/live/google-account-consent.live.mts` is a manual, opt-in probe of the
actual Google consent response, identity, granted scopes, own Gmail profile and primary owned
calendar. It stores no credential and sends no mail or calendar writes. Local simulated-provider
and database tests establish refusal/transaction behavior; they do not establish live Google
acceptance. The manual probe has not been run as part of this source change.

`services/chief-of-staff/tests/live/agent-mailbox-all.live.mts` checks the "read + drafts" permission
end to end with one Google sign-in: it shows whether the Gmail, Calendar and Drive APIs are switched
on in the Google Cloud project, then runs the draft, Drive and calendar-event probes with that
permission and withdraws it at Google afterwards. It prints only booleans and Google's short refusal
reasons, and stores nothing.

## Models (General page)

The **Models** section on General is read-only. It shows the address of the model gateway, whether
Lares runs it or it is managed elsewhere, whether it is answering (with the time it was checked), and
for each purpose (Brain, Writer, Utility, Gate, Embed) whether the gateway serves it, which provider
and model are behind it where the gateway says, and which agents use it. It reads this once each time
the page opens, through the keeper, and never makes a model request or costs money. "Provider not
tested" means exactly that: Lares has checked that the gateway answers, not that the provider behind
it accepts a request, because testing that sends a paid request. A gateway managed elsewhere shows
only whether it is reachable.

## Saved links from Notion (the Clipping card)

Links saved into one Notion database you choose (phone share sheet, browser clipper, or a pasted link
in a new row) are brought into the inbox at each digest pass and read and filed by the digest like
any other link; the same link saved twice, or a pass that runs twice, never makes a second copy.
Edits and trashing in Notion follow the clip only while it still waits in the inbox, never after it is
filed. The database needs a title column and one URL column. Only links are copied, never the pages.

Set it up on the Notion page under Integrations, in the Clipping card (in the folded part below
**1. Connect** and **2. Which agents may use Notion**):

1. Connect Notion under 1. Connect, switch the chief of staff on under 2. Which agents may use Notion,
   and share the database with your Lares connection in Notion (the three dots, then Connections).
2. Paste the database's link and press Read database. The chief of staff reads it within a minute and
   the card lists the columns it found, with the URL column already chosen when there is one clear
   choice.
3. Pick the columns (URL is required; note, tags and saved-at are optional) and press Save columns.
   Saving starts the import from now: links saved before that are not imported, and changing to a
   different database starts again from now.
4. Optionally press Add Status, For and Origin columns. It adds only the columns that are missing and
   never changes one that already exists; a column with the same name but another type is reported
   and left alone.
5. Press Test, then press Import now (or wait for the next digest).

**Test** reads one page of rows and says how many links would be imported, how many came from the URL
column and how many from the title, how many rows have no link, and how many were already imported.
It writes nothing. **Import now** runs one import pass, the same one the digest runs; the two never
run at the same time. The switch that lets the chief of staff receive the Notion key is not on this
card any more: it is the agent's switch under **2. Which agents may use Notion** (the keeper restarts
that one agent after you confirm the list shown; switching it off takes the key away again). Only the
installation's owner sees the switches. A line at the top of the card says how clipping last went:
waiting for a request, last fetch finished (with how many new links), failed and why, or not set up.
The Source buttons
(Notion, Karakeep, Both) choose which source the digest reads; Both is for the changeover, and nothing
in Karakeep is deleted.

The buttons that read Notion work through requests the chief of staff answers within a minute (the
card checks every 5 seconds while one is waiting). If the chief of staff has not picked a request up,
or not finished it, within ten minutes the card says "The chief of staff did not pick this up." or
"The chief of staff did not finish this."; that means the agent is not running or is not switched on for Notion,
not that Notion said no. "Clipping status unavailable." means Lares could not read its own records.
If Notion cannot be read (not shared with the connection, key refused, column changed, rate limit,
timeout) the card and the digest message say so in one line, a repair entry is opened, and the last
good fetch time is kept; it never shows a quiet "0 new".

This supports exactly one organisation-wide source using the Notion key the keeper manages, and does
not move existing Karakeep bookmarks. A link saved in Notion first and in Karakeep later still lands
twice (only the Notion side checks for the other). The live probe
`services/chief-of-staff/tests/live/notion-clipping.live.mts` is what shows how Notion really answers;
run it by hand when the pinned Notion API version or the SDK changes.

## Not done yet

- Disconnecting an account does not revoke the token at Google.
- Adding a capability to an agent from this page is done in Edit agent, not on the Integrations
  page.
- Account-aware runtime use and managed-agent consent wiring remain pending integration.
