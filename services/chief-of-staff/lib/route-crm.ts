/**
 * The track routing engine's two sources: the connected CRM (through the contract) and the shared
 * Vault. Nothing here knows a CRM vendor.
 */
import { connectedCrm } from "@lares/crm";
import { vaultBrokerRequest } from "@lares/agent-kit/vault-broker-client";
import type { RoutedTrack, OpenOpportunity } from "./route-classify.js";
import type { Track, TrackItem } from "@lares/agent-kit/tracks";

/** Bundles the CRM reads the route engine needs. A CRM without `exchangeSignals` cannot be routed
 *  from, and says so plainly. */
export function makeRouteCrmClient() {
  const crm = connectedCrm();
  const signals = crm.extras.exchangeSignals;
  if (!signals) throw new Error("The connected CRM has no synced mail or calendar to route from");
  return {
    listTracks: () => crm.tracks().listTracks(),
    ...signals,
  };
}

/** Keeper exposes only visible, shared Vault tracks under current use authority. Track Markdown
 * remains untrusted background; this adapter does not turn it into a write grant. */
export function makeRouteVaultClient(ownerMemberId: string) {
  async function read(personId?: string): Promise<Array<{home:string;tracks:Array<{track:Track;items:TrackItem[]}>}>> {
    const result = await vaultBrokerRequest<{homes?:Array<{home:string;tracks:Array<{track:Track;items:TrackItem[]}>}>}>(
      "tracks.list-scheduled", { ownerMemberId, ...(personId ? { personId } : {}) },
    );
    if (!Array.isArray(result.homes)) throw new Error("Authorized Vault tracks are unavailable");
    return result.homes;
  }
  return {
    async listTracks(): Promise<RoutedTrack[]> {
      const homes = await read();
      return homes.flatMap((home) => home.tracks.map(({track}) => ({...track,home:home.home})));
    },
    async listOpenItemsForPerson(personId: string): Promise<OpenOpportunity[]> {
      const homes = await read(personId);
      return homes.flatMap((home) => home.tracks.flatMap(({track,items}) => items.map((item) => ({
        id:item.id,name:item.note,stage:item.step,home:home.home,trackId:track.id,
      }))));
    },
  };
}
