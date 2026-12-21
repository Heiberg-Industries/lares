'use client';
import { useState } from 'react';
import type { ConnectorStatus } from '../lib/connector-schema';
import { ConnectorForm } from './ConnectorForm';
import { CrmMapping } from './CrmMapping';

/** The CRM page's two cards share one live connection state: connecting or disconnecting updates the field choices
 *  without a reload, and a restart started by either card holds both until it settles. */
export function CrmConnection({ connector, privateNote, connectorId }: { connector: ConnectorStatus; privateNote: string; connectorId: string }) {
  const [status, setStatus] = useState(connector);
  return <>
    <ConnectorForm connector={connector} initial={connector} privateNote={privateNote} onStatus={setStatus} live={status} />
    <CrmMapping connectorId={connectorId} connector={status} onStatus={setStatus} />
  </>;
}
