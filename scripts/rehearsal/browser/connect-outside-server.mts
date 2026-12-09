// Setup step: connect one real outside server with the test key through the console, then confirm
// its tools and levels are shown. Adopts the agent first and sets the Public check's tool to Public lookup.
// Values: OUTSIDE_SERVER_FILE (NAME=, URL=, TOKEN=), AGENT_NAME_FILE, PUBLIC_LOOKUP_TOOL_FILE.
import { CheckFailed, adoptAgent, connectServer, fileKey, fileValue, openConnector, withConsole } from './console.mjs';
import { runCheck } from '../checks/lib/config.mjs';

await runCheck(() => withConsole(async s => {
  const name = fileKey('OUTSIDE_SERVER_FILE', 'NAME');
  // A freshly imported agent has no owner yet: adopt it first, or connecting is refused.
  await adoptAgent(s, fileValue('AGENT_NAME_FILE'));
  // The Public check's tool must be a Public lookup (the console defaults read-only tools to Private lookup, which
  // Slack channels never offer). The Private check's tool, when named, is set explicitly.
  const levels: Record<string, 'public-lookup' | 'private-lookup'> = { [fileValue('PUBLIC_LOOKUP_TOOL_FILE')]: 'public-lookup' };
  try { levels[fileValue('PRIVATE_LOOKUP_TOOL_FILE')] = 'private-lookup'; } catch { /* optional: the default is already Private lookup */ }
  await connectServer(s, { name, url: fileKey('OUTSIDE_SERVER_FILE', 'URL'), token: fileKey('OUTSIDE_SERVER_FILE', 'TOKEN') }, fileValue('AGENT_DISPLAY_NAME_FILE'), levels);
  await openConnector(s, name);
  const levels = await s.page.getByLabel(/^Level of /).count();
  if (levels === 0) throw new CheckFailed('the server is connected but the console shows no tool levels');
}));
