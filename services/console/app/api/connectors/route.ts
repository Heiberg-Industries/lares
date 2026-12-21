import { cookies } from 'next/headers';
import { withConsoleAdmission } from '../../../lib/admission-error';
import { mayUse, memberAuditAddress, sessionMember } from '../../../lib/auth';
import { keeper, KeeperRefusedError, KeeperUnavailableError } from '../../../lib/keeper-client';
import { connectorStatusFor } from '../../../lib/connectors';
import { z } from 'zod';
import { checkAnswer, connectorRequest, crmFieldSchema } from '../../../lib/connector-schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const failed = (code: string, status: number) => response({ ok: false, code }, status);
function sameOrigin(req: Request): boolean {
  try {
    const configured = process.env.CONSOLE_OAUTH_REDIRECT;
    const origin = configured ? new URL(configured).origin : process.env.NODE_ENV !== 'production' ? new URL(req.url).origin : null;
    return !!origin && req.headers.get('origin') === origin;
  } catch { return false; }
}
async function input(req: Request): Promise<unknown> {
  if (new URL(req.url).search || req.headers.get('content-type')?.split(';')[0] !== 'application/json' || !req.body) throw new Error('Invalid request');
  const reader = req.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      length += chunk.value.length;
      if (length > 16_384) throw new Error('Invalid request');
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
async function handlePOST(req: Request): Promise<Response> {
  const member = await sessionMember((await cookies()).get('lares_session')?.value);
  const sessionToken = (await cookies()).get('lares_session')?.value;
  if (!sessionToken || !mayUse(member, 'member')) return failed('sign-in-required', 401);
  if (!sameOrigin(req)) return failed('origin-refused', 403);
  const actor = await memberAuditAddress(member.id);
  if (!actor) return failed('sign-in-required', 401);
  let parsed;
  try { parsed = connectorRequest.safeParse(await input(req)); } catch { return mayUse(member, 'owner') ? failed('invalid-request', 400) : failed('owner-required', 403); }
  if (!parsed.success) return mayUse(member, 'owner') ? failed('invalid-request', 400) : failed('owner-required', 403);
  const command = parsed.data;
  // Only the owner changes or tests a connection; the keeper repeats the check. Anyone signed in may read the status.
  if (command.operation !== 'status' && !mayUse(member, 'owner')) return failed('owner-required', 403);
  try {
    if (command.operation === 'status') {
      const view = await connectorStatusFor(sessionToken, actor);
      return view.kind === 'status' ? response({ ok: true, connectors: view.connectors }) : failed('unavailable-before-send', 503);
    }
    if (command.operation === 'check') {
      const answer = checkAnswer.parse(await keeper('connector.check', { sessionToken, id: command.id, ...(command.address ? { address: command.address } : {}), ...(command.key ? { key: command.key } : {}), ...(command.choice ? { choice: command.choice } : {}) }, actor));
      return response({ ok: true, check: answer });
    }
    if (command.operation === 'fields') {
      const answer = z.object({ fields: z.array(crmFieldSchema) }).parse(await keeper('connector.fields', { sessionToken, id: command.id }, actor));
      return response({ ok: true, fields: answer.fields });
    }
    if (command.operation === 'mapping') await keeper('connector.mapping.save', { sessionToken, id: command.id, mapping: command.mapping }, actor);
    else if (command.operation === 'save') await keeper('connector.save', { sessionToken, id: command.id, ...(command.address ? { address: command.address } : {}), ...(command.key ? { key: command.key } : {}), ...(command.choice ? { choice: command.choice } : {}) }, actor);
    else await keeper('connector.disconnect', { sessionToken, id: command.id }, actor);
  } catch (error) {
    if (error instanceof KeeperUnavailableError) return failed(error.outcomeMayBeUnknown ? 'outcome-unknown' : 'unavailable-before-send', 503);
    if (error instanceof KeeperRefusedError) return response({ ok: false, code: 'request-refused', message: error.message.replace(/^keeper: /, '').slice(0, 300) }, 409);
    return failed('outcome-unknown', 503);
  }
  const view = await connectorStatusFor(sessionToken, actor);
  return view.kind === 'status' ? response({ ok: true, connectors: view.connectors }) : failed('outcome-unknown', 503);
}

export const POST = withConsoleAdmission(handlePOST);
