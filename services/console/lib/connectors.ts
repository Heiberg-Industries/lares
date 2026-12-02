import { keeper } from './keeper-client';
import { connectorStatusList, type ConnectorView } from './connector-schema';

/** The keeper checks the session itself; this only asks it. A keeper outage is "unavailable", never "nothing connected". */
export async function connectorStatusFor(sessionToken: string, actor: string): Promise<ConnectorView> {
  try {
    const parsed = connectorStatusList.parse(await keeper('connector.status', { sessionToken }, actor));
    return { kind: 'status', connectors: parsed.connectors, privateNote: parsed.privateNote };
  } catch { return { kind: 'unavailable' }; }
}
