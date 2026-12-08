// Check: a tool that changes something shows an approval card in web chat, and approving it works.
// Values: AGENT_NAME_FILE (the agent's short name in the console's address), AGENT_DISPLAY_NAME_FILE,
// APPROVAL_PROMPT_FILE (a message that makes the agent use a "changes something" tool).
import { CheckFailed, fileValue, visit, withConsole } from './console.mjs';
import { runCheck, setting } from '../checks/lib/config.mjs';

await runCheck(() => withConsole(async s => {
  const wait = Number((() => { try { return setting('REPLY_WAIT_SECONDS'); } catch { return '120'; } })()) * 1000;
  const { page } = s;
  await visit(s, `/chat/${encodeURIComponent(fileValue('AGENT_NAME_FILE'))}`);
  const box = page.getByLabel(`Message ${fileValue('AGENT_DISPLAY_NAME_FILE')}`);
  await box.fill(fileValue('APPROVAL_PROMPT_FILE'))
    .catch(() => { throw new CheckFailed('web chat did not open for the agent'); });
  await page.getByRole('button', { name: 'Send message' }).click();
  const card = page.locator('.lares-approval').first();
  await card.waitFor({ timeout: wait }).catch(() => { throw new CheckFailed('no approval card appeared in web chat'); });
  if (!(await card.getByText('Needs your approval').isVisible())) throw new CheckFailed('the approval card does not say it needs approval');
  const approve = card.getByRole('button').first();
  if (await approve.isDisabled()) throw new CheckFailed('the approval card has no usable button');
  await approve.click();
  await page.getByText(/You approved this/).first().waitFor({ timeout: wait })
    .catch(() => { throw new CheckFailed('approving the card did not take effect'); });
}));
