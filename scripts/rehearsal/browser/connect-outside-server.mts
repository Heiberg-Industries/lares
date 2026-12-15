// Setup step: connect one real outside server with the test key through the console, then confirm
// its tools and levels are shown. Adopts and starts the agent first (a connector page offers only agents that
// have started), and sets the Public check's tool to Public lookup.
// Values: OUTSIDE_SERVER_FILE (NAME=, URL=, TOKEN=), AGENT_NAME_FILE, PUBLIC_LOOKUP_TOOL_FILE.
import { CheckFailed, adoptAgent, agentNotStarted, connectServer, fileKey, fileValue, openConnector, withConsole } from './console.mjs';
import { runCheck } from '../checks/lib/config.mjs';
import { execFileSync } from 'node:child_process';

await runCheck(() => withConsole(async s => {
  const name = fileKey('OUTSIDE_SERVER_FILE', 'NAME');
  // A freshly imported agent has no owner yet: adopt it first, or connecting is refused.
  const agent = fileValue('AGENT_NAME_FILE');
  await adoptAgent(s, agent);
  // Adopting is what lets it start; until it has started, the connector page does not offer it.
  if (await agentNotStarted(s, agent)) {
    try { execFileSync('sudo', ['lares', 'agent', 'start', agent, '--yes'], { stdio: 'inherit', timeout: 600_000 }); }
    catch { throw new CheckFailed(`starting the agent failed (sudo lares agent start ${agent} --yes)`); }
    const until = Date.now() + 180_000;
    while (await agentNotStarted(s, agent)) {
      if (Date.now() > until) throw new CheckFailed('the agent was started but its page still says it has not started');
      await s.page.waitForTimeout(5_000);
    }
  }
  // The Public check's tool must be a Public lookup (the console defaults read-only tools to Private lookup, which
  // Slack channels never offer). The Private check's tool, when named, is set explicitly.
  const levels: Record<string, 'public-lookup' | 'private-lookup'> = { [fileValue('PUBLIC_LOOKUP_TOOL_FILE')]: 'public-lookup' };
  try { levels[fileValue('PRIVATE_LOOKUP_TOOL_FILE')] = 'private-lookup'; } catch { /* optional: the default is already Private lookup */ }
  await connectServer(s, { name, url: fileKey('OUTSIDE_SERVER_FILE', 'URL'), token: fileKey('OUTSIDE_SERVER_FILE', 'TOKEN') }, fileValue('AGENT_DISPLAY_NAME_FILE'), levels);
  await openConnector(s, name);
  const shown = await s.page.getByLabel(/^Level of /).count();
  if (shown === 0) throw new CheckFailed('the server is connected but the console shows no tool levels');
}));
