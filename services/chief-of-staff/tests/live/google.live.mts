/** Manual opt-in live probe for the Google send permission: what Google really does when a mailbox that was connected
 * with "read + drafts + send" sends one email and invites one guest, and what it does with a drafts-only token.
 * Run from services/chief-of-staff:  RUN_GOOGLE_SEND_LIVE=1 pnpm exec tsx tests/live/google.live.mts
 * Inputs (environment):
 *   RUN_GOOGLE_SEND_LIVE=1                       manual opt-in
 *   GOOGLE_LIVE_CLIENT_ID, GOOGLE_LIVE_CLIENT_SECRET   the OAuth client the accounts were connected with
 *   GOOGLE_LIVE_REFRESH_TOKEN                    a refresh token granted with the "read+mail-draft+send" power
 *   GOOGLE_LIVE_DRAFT_ONLY_REFRESH_TOKEN         optional: one granted with only "read+mail-draft"
 * Use a throwaway account. The email and the invite go to the account itself; the event is deleted afterwards.
 * Only booleans are printed, never addresses, tokens or message text:
 *   consentListsSend        the token reports gmail.send (or a broader mail scope)
 *   sendAccepted            messages.send to self returned an id
 *   sentMessageReadBack     the message is in the mailbox with the SENT label
 *   inviteCreated           events.insert with an attendee and sendUpdates=all returned an id
 *   attendeeReadBack        events.get lists the attendee
 *   eventDeleted            events.delete removed it
 *   draftOnlySendRefused    (only when the second token is given) Google refused the send with 403
 */
import { google } from 'googleapis';

if (process.env.RUN_GOOGLE_SEND_LIVE !== '1') throw new Error('Manual opt-in required');
const { GOOGLE_LIVE_CLIENT_ID: id, GOOGLE_LIVE_CLIENT_SECRET: secret, GOOGLE_LIVE_REFRESH_TOKEN: refresh, GOOGLE_LIVE_DRAFT_ONLY_REFRESH_TOKEN: draftOnly } = process.env;
if (!id || !secret || !refresh) throw new Error('Set GOOGLE_LIVE_CLIENT_ID, GOOGLE_LIVE_CLIENT_SECRET and GOOGLE_LIVE_REFRESH_TOKEN');

const result: Record<string, boolean> = { consentListsSend: false, sendAccepted: false, sentMessageReadBack: false, inviteCreated: false,
  attendeeReadBack: false, eventDeleted: false, ...(draftOnly ? { draftOnlySendRefused: false } : {}) };
const raw = (to: string) => Buffer.from([`To: ${to}`, 'Subject: send permission probe', 'Content-Type: text/plain; charset=UTF-8', '', 'probe'].join('\r\n')).toString('base64url');
let eventId: string | undefined;
const client = (token: string) => { const auth = new google.auth.OAuth2(id, secret); auth.setCredentials({ refresh_token: token }); return auth; };
try {
  const auth = client(refresh);
  const { credentials } = await auth.refreshAccessToken();
  const info = await auth.getTokenInfo(credentials.access_token as string);
  result.consentListsSend = info.scopes.some(s => ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/'].includes(s));
  const gmail = google.gmail({ version: 'v1', auth });
  const self = (await gmail.users.getProfile({ userId: 'me' })).data.emailAddress as string;
  const sent = await gmail.users.messages.send({ userId: 'me', requestBody: { raw: raw(self) } });
  result.sendAccepted = !!sent.data.id;
  if (sent.data.id) {
    try { result.sentMessageReadBack = ((await gmail.users.messages.get({ userId: 'me', id: sent.data.id, format: 'minimal' })).data.labelIds ?? []).includes('SENT'); } catch { /* read scope may be narrower */ }
  }
  const calendar = google.calendar({ version: 'v3', auth });
  const start = new Date(Date.now() + 7 * 864e5), end = new Date(start.getTime() + 36e5);
  const created = await calendar.events.insert({ calendarId: 'primary', sendUpdates: 'all',
    requestBody: { summary: 'send permission probe', start: { dateTime: start.toISOString() }, end: { dateTime: end.toISOString() }, attendees: [{ email: self }] } });
  eventId = created.data.id ?? undefined;
  result.inviteCreated = !!eventId;
  if (eventId) result.attendeeReadBack = ((await calendar.events.get({ calendarId: 'primary', eventId })).data.attendees ?? []).some(a => a.email === self);
  if (draftOnly) {
    const other = client(draftOnly);
    const g2 = google.gmail({ version: 'v1', auth: other });
    try { await g2.users.messages.send({ userId: 'me', requestBody: { raw: raw(self) } }); }
    catch (e) { result.draftOnlySendRefused = (e as { status?: number; code?: number }).status === 403 || (e as { code?: number }).code === 403; }
  }
} catch {
  /* every flag that is still false says where it stopped */
} finally {
  if (eventId) {
    try { await google.calendar({ version: 'v3', auth: client(refresh) }).events.delete({ calendarId: 'primary', eventId, sendUpdates: 'none' }); result.eventDeleted = true; } catch { /* left for the owner to delete */ }
  }
  console.log(JSON.stringify(result));
}
