/**
 * Shared by the rehearsal's headless-browser steps. Drives the console the way a person would, by
 * its labels and visible words, so it works on the PREVIOUS release's console as well as the
 * candidate's. Every value (the console's address, the signed-in session, the outside server's
 * address and test key, names, prompts) is read from a file on the throwaway server that the
 * rehearsal config names; nothing about an installation is in this repository.
 *
 * Sign-in: the console signs people in through an outside provider, which cannot be scripted. The
 * rehearsal instead sets the console's own session cookie from a file on the server
 * (CONSOLE_SESSION_FILE, an owner's session value taken from the throwaway server's database).
 *
 * Browser: the browser binary is not downloaded here. CHROMIUM_PATH (plain config setting, optional)
 * names an installed Chromium; without it Playwright uses the one setup/install-browser.sh put on
 * the server. Playwright sends no usage reports; nothing here switches any on.
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { CheckFailed, fileValue, setting } from '../checks/lib/config.mjs';

export { CheckFailed, fileValue, setting };

/** KEY from a KEY=value file named by the config under FILE_KEY (for files holding several values). */
export function fileKey(fileKey: string, key: string): string {
  const path = setting(fileKey);
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { throw new CheckFailed(`the file named by ${fileKey} cannot be read`); }
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0 && line.slice(0, at).trim() === key && line.slice(at + 1).trim()) return line.slice(at + 1).trim();
  }
  throw new CheckFailed(`the file named by ${fileKey} has no ${key}`);
}

export interface Session { browser: Browser; context: BrowserContext; page: Page; base: string }

/** Open a signed-in page on the console. Close it with `await session.browser.close()`. */
export async function openConsole(): Promise<Session> {
  const base = fileValue('CONSOLE_URL_FILE').replace(/\/+$/, '');
  let executablePath: string | undefined;
  try { executablePath = setting('CHROMIUM_PATH'); } catch { executablePath = undefined; }
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    .catch(() => { throw new CheckFailed('the headless browser could not start (run setup/install-browser.sh, or set CHROMIUM_PATH)'); });
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const url = new URL(base);
  await context.addCookies([{ name: 'lares_session', value: fileValue('CONSOLE_SESSION_FILE'), domain: url.hostname, path: '/', secure: url.protocol === 'https:', httpOnly: true }]);
  context.setDefaultTimeout(30_000);
  const page = await context.newPage();
  return { browser, context, page, base };
}

/** Go to a console path and stop with a plain line if the console sent us to sign in. */
export async function visit(s: Session, path: string): Promise<void> {
  await s.page.goto(`${s.base}${path}`, { waitUntil: 'domcontentloaded' })
    .catch(() => { throw new CheckFailed('the console could not be reached'); });
  if (new URL(s.page.url()).pathname.startsWith('/sign-in')) throw new CheckFailed('the console asked to sign in: the session file is missing, expired or not an owner');
}

/** Run a step with a browser, always closing it. */
export async function withConsole(body: (s: Session) => Promise<void>): Promise<void> {
  const s = await openConsole();
  try { await body(s); } finally { await s.browser.close().catch(() => undefined); }
}

/** Adopt the agent under the signed-in owner (a freshly imported agent has no owner, and connecting is refused until it has one).
 *  The adopt button is on the agent page's Access tab, whose content is only rendered once the tab is open. Never assumes:
 *  it fails unless the Access tab ends up showing the agent's access settings, which only an adopted agent has. */
export async function adoptAgent(s: Session, agentName: string): Promise<void> {
  await visit(s, `/settings/personality/${encodeURIComponent(agentName)}`);
  const tab = s.page.getByRole('tab', { name: 'Access', exact: true });
  await tab.click({ timeout: 30_000 }).catch(() => { throw new CheckFailed('the agent page has no Access tab (is the agent imported?)'); });
  const adopt = s.page.getByRole('button', { name: 'Adopt under my identity' });
  const adopted = s.page.getByText('Who may use this agent');
  await adopt.or(adopted).first().waitFor({ timeout: 30_000 })
    .catch(() => { throw new CheckFailed('the Access tab shows neither the adopt button nor the agent\'s access settings'); });
  if (await adopt.isVisible().catch(() => false)) {
    await adopt.click();
    await s.page.getByText('Agent access saved.').waitFor({ timeout: 30_000 })
      .catch(() => { throw new CheckFailed('adopting the agent did not finish (the session may not be the installation owner\'s)'); });
  }
  await s.page.reload({ waitUntil: 'domcontentloaded' });
  await s.page.getByRole('tab', { name: 'Access', exact: true }).click();
  await adopted.waitFor({ timeout: 30_000 })
    .catch(() => { throw new CheckFailed('the agent is still not adopted: its Access tab shows no access settings after adopting'); });
}

/** True while the agent's page still says it has not been started (it is then not offered for connectors). */
export async function agentNotStarted(s: Session, agentName: string): Promise<boolean> {
  await visit(s, `/settings/personality/${encodeURIComponent(agentName)}`);
  // isVisible() does not wait, so wait for the page's status section to render before reading it.
  await s.page.getByText('About this agent').first().waitFor({ timeout: 30_000 })
    .catch(() => { throw new CheckFailed('the agent page did not show its status section'); });
  return s.page.getByText('Not started yet.').first().isVisible();
}

/** Add a custom connector (name, address, token) and give access to one agent. Works on the previous release's console. */
export async function connectServer(s: Session, server: { name: string; url: string; token: string }, agentDisplayName?: string,
  levels: Record<string, 'public-lookup' | 'private-lookup' | 'changes-something'> = {}): Promise<void> {
  const { page } = s;
  await visit(s, '/settings/connections/outside-tools/new');
  await page.getByLabel('Name', { exact: true }).fill(server.name);
  await page.getByLabel('Server URL').fill(server.url);
  await page.getByLabel('Authentication').selectOption({ label: 'Token' });
  await page.getByRole('button', { name: /^(Continue|Try again)$/ }).click();
  await page.waitForURL(/\/outside-tools\/[^/?]+/, { timeout: 90_000 })
    .catch(() => { throw new CheckFailed('adding the server did not reach its page (the console said no, or the server could not be reached)'); });
  const access = page.getByRole('region', { name: 'Give agents access' });
  await access.waitFor({ timeout: 30_000 }).catch(() => { throw new CheckFailed('the new server\'s page has no "Give agents access" section'); });
  // The console labels the agent by its name or its display name, in whatever case it was written: match either, ignoring case.
  if (agentDisplayName) await access.getByLabel(new RegExp(`^\\s*${agentDisplayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')).first().check({ timeout: 30_000 })
    .catch(() => { throw new CheckFailed('the "Give agents access" section does not offer the test agent (by its display name, ignoring case)'); });
  else await access.getByRole('checkbox').first().check();
  await access.getByLabel(/^Token/).fill(server.token);
  await access.getByLabel(/I allow Lares to send this token/).check();
  await access.getByRole('button', { name: 'Find tools' }).click();
  await access.getByRole('button', { name: 'Give access' }).waitFor({ timeout: 90_000 })
    .catch(async () => {
      // The console refuses before asking the server when the agent may not use outside tools at all.
      if (/holds no "outside" grant/.test(await access.innerText().catch(() => '')))
        throw new CheckFailed('the agent may not use outside tools: give its agent.json an "outside" grant (read is enough)');
      throw new CheckFailed('the console did not list the server\'s tools (the key may be wrong)');
    });
  // Choose the level of each named tool before accepting; the console defaults read-only tools to Private lookup.
  for (const [tool, level] of Object.entries(levels)) {
    const menu = access.getByLabel(`Level of ${tool}`, { exact: true });
    await menu.waitFor({ timeout: 10_000 }).catch(() => { throw new CheckFailed(`the console shows no level menu for the tool ${tool}`); });
    await menu.selectOption(level);
  }
  await access.getByRole('button', { name: 'Give access' }).click();
  // Optional "let it ask first" question, then the finished sentence.
  const done = access.getByText(/^Done\./);
  const ask = access.getByRole('button', { name: /Let .* ask first/ });
  for (let i = 0; i < 30; i++) {
    if (await done.isVisible().catch(() => false)) return;
    if (await ask.isVisible().catch(() => false)) {
      await ask.click();
      await access.getByRole('button', { name: 'Yes, let it ask first' }).click();
    }
    const error = access.getByText(/could not|failed|Start over/i).first();
    if (await error.isVisible().catch(() => false)) throw new CheckFailed(`connecting did not finish: ${((await error.textContent()) ?? '').trim().slice(0, 120)}`);
    await page.waitForTimeout(2_000);
  }
  throw new CheckFailed('connecting did not finish within a minute');
}

/** Open a connector's own page from the list, by its name. */
export async function openConnector(s: Session, name: string): Promise<void> {
  await visit(s, '/settings/connections/outside-tools');
  const link = s.page.getByRole('link', { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first();
  await link.click({ timeout: 15_000 }).catch(() => { throw new CheckFailed('the connector is not in the console\'s list'); });
  await s.page.waitForURL(/\/outside-tools\/[^/?]+/);
}
