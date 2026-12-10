// Check: change a tool's level in the console, restart the keeper, and see the tool and its level
// still there. Values: OUTSIDE_SERVER_FILE (NAME=), OUTSIDE_TOOL_FILE (a tool's name),
// KEEPER_CONTAINER (plain: the keeper's container name; restarted with docker).
import { execFileSync } from 'node:child_process';
import { CheckFailed, fileKey, fileValue, openConnector, withConsole } from './console.mjs';
import { runCheck, setting } from '../checks/lib/config.mjs';

await runCheck(() => withConsole(async s => {
  const { page } = s;
  const name = fileKey('OUTSIDE_SERVER_FILE', 'NAME'), tool = fileValue('OUTSIDE_TOOL_FILE');
  await openConnector(s, name);
  const level = page.getByLabel(`Level of ${tool}`).first();
  await level.waitFor({ timeout: 20_000 }).catch(() => { throw new CheckFailed('the tool has no level in the console'); });
  const before = await level.inputValue();
  const target = before === 'private-lookup' ? 'public-lookup' : 'private-lookup';
  await level.selectOption(target);
  const accept = page.getByRole('button', { name: /^Accept as / });
  if (await accept.isVisible({ timeout: 2_000 }).catch(() => false)) await accept.click();
  // A chosen level is only a draft until "Save levels (n)" is pressed.
  const save = page.getByRole('button', { name: /^Save levels/ });
  await save.click({ timeout: 10_000 }).catch(() => { throw new CheckFailed('there is no Save levels button after choosing a level'); });
  // Saving takes a while (the agent is updated); the console then says "Saved." and the count goes.
  await page.getByRole('status').filter({ hasText: /^Saved\.$/ }).first().waitFor({ timeout: 90_000 })
    .catch(() => { throw new CheckFailed('saving the level did not finish'); });
  await page.waitForFunction(([label, want]) => (document.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null)?.value === want, [`Level of ${tool}`, target] as const, { timeout: 30_000 })
    .catch(() => { throw new CheckFailed('the new level was not kept after choosing it'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  if (await page.getByLabel(`Level of ${tool}`).first().inputValue() !== target) throw new CheckFailed('the level did not save');

  try { execFileSync('docker', ['restart', setting('KEEPER_CONTAINER')], { stdio: 'ignore', timeout: 120_000 }); }
  catch { throw new CheckFailed('the keeper could not be restarted'); }
  // Wait for the console to answer again, then read the tool again.
  let back = false;
  for (let i = 0; i < 40 && !back; i++) {
    await page.waitForTimeout(3_000);
    back = await page.reload({ waitUntil: 'domcontentloaded' }).then(r => !!r && r.ok(), () => false);
    if (back && !(await page.getByLabel(`Level of ${tool}`).first().isVisible().catch(() => false))) back = false;
  }
  if (!back) throw new CheckFailed('after the keeper restarted the tool is not shown again');
  if (await page.getByLabel(`Level of ${tool}`).first().inputValue() !== target) throw new CheckFailed('after the keeper restarted the level is not the one chosen');
}));
