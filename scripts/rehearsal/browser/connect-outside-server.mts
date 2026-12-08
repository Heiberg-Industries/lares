// Setup step: connect one real outside server with the test key through the console, then confirm
// its tools and levels are shown. Values: OUTSIDE_SERVER_FILE (NAME=, URL=, TOKEN=), AGENT_NAME_FILE.
import { CheckFailed, connectServer, fileKey, fileValue, openConnector, withConsole } from './console.mjs';
import { runCheck } from '../checks/lib/config.mjs';

await runCheck(() => withConsole(async s => {
  const name = fileKey('OUTSIDE_SERVER_FILE', 'NAME');
  await connectServer(s, { name, url: fileKey('OUTSIDE_SERVER_FILE', 'URL'), token: fileKey('OUTSIDE_SERVER_FILE', 'TOKEN') }, fileValue('AGENT_DISPLAY_NAME_FILE'));
  await openConnector(s, name);
  const levels = await s.page.getByLabel(/^Level of /).count();
  if (levels === 0) throw new CheckFailed('the server is connected but the console shows no tool levels');
}));
