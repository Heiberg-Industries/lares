// Check: a new outside server can be connected through the console after the update.
// Values: NEW_SERVER_FILE (NAME=, URL=, TOKEN=), AGENT_DISPLAY_NAME_FILE.
import { CheckFailed, connectServer, fileKey, fileValue, openConnector, withConsole } from './console.mjs';
import { runCheck } from '../checks/lib/config.mjs';

await runCheck(() => withConsole(async s => {
  const name = fileKey('NEW_SERVER_FILE', 'NAME');
  await connectServer(s, { name, url: fileKey('NEW_SERVER_FILE', 'URL'), token: fileKey('NEW_SERVER_FILE', 'TOKEN') }, fileValue('AGENT_DISPLAY_NAME_FILE'));
  await openConnector(s, name);
  if (await s.page.getByLabel(/^Level of /).count() === 0) throw new CheckFailed('the new server connected but the console shows no tool levels');
}));
