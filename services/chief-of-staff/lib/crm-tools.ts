/**
 * The CRM tools are offered only when a CRM is connected. Decided where the session's tool list is
 * decided (once per conversation, `agent/tools/catalogue.ts`), so a conversation never carries tools
 * that can only fail. The agent is told why in the connections text ("no CRM is connected").
 */
import { connectedCrmId } from "@lares/crm";

/** The capability whose tools need a connected CRM. */
const CRM_CAPABILITY = "crm";

export function withoutCrmTools(
  names: readonly string[],
  catalogue: Readonly<Record<string, { readonly capability: string }>>,
  connected: boolean = connectedCrmId() !== null,
): string[] {
  return connected ? [...names] : names.filter((name) => catalogue[name]?.capability !== CRM_CAPABILITY);
}
