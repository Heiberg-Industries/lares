import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { hashOf, loadDefinition, manifestViewOf } from '@lares/agent-kit/definition';
import { assertDeclarationIntegrity } from '@lares/agent-kit/manifest';
import { KeeperRefusedError } from './actions.js';
import { DEFINITION_NAMESPACE_UNAVAILABLE, withDefinitionNamespace } from './definition-namespace.js';
import { credentialConsumers } from './credential-consumers.js';
import type { CredentialRuntime } from './credential-activation.js';
import { inventoryGrants, type CredentialConsumer, type CredentialRecord } from './credential-state.js';
import type { KeeperConfig } from './config.js';
import type { DockerBoundary } from './docker.js';
import type { AgentLifecycle } from './lifecycle.js';
import { z } from 'zod';
import { NOTION_SYNC_NAME, NOTION_SYNC_SERVICE, type NotionSyncService } from './sync-service.js';

function canonical(value: unknown): string {
  const sorted = (v: any): any => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
  return JSON.stringify(sorted(value));
}
/** How long a credential change waits for the definition lock before it is refused. Short: a change that
 * meets other agent work is refused at once rather than queued to restart agents at a surprising later time. */
export const CREDENTIAL_LOCK_WAIT_MS = 2_000;
const CREDENTIAL_LOCK_BUSY = 'Agent changes in progress; refresh status before Apply';
/** Uses the SAME namespace lock as definitions and door mutations, through withDefinitionNamespace, so the
 * lifecycle's own namespace calls inside the work reuse this holder's connection instead of waiting on it.
 * Never acts on unowned Docker services.
 */
export class OwnedCredentialRuntime implements CredentialRuntime {
  constructor(private pool: Pool, private config: KeeperConfig, private lifecycle: AgentLifecycle, private docker: DockerBoundary, private sync?: NotionSyncService) {}
  async locked<T>(work: () => Promise<T>): Promise<T> {
    let entered = false;
    try {
      return await withDefinitionNamespace(this.pool, () => { entered = true; return work(); }, { waitMs: CREDENTIAL_LOCK_WAIT_MS });
    } catch (error) {
      // Only the wait for the lock is turned into the refusal; an error from the work itself keeps its own meaning.
      if (!entered && error instanceof Error && error.message === DEFINITION_NAMESPACE_UNAVAILABLE) throw new KeeperRefusedError(CREDENTIAL_LOCK_BUSY);
      throw error;
    }
  }
  private async owned(name: string, incarnation: string, revision?: string | null, requireRunning = false) {
    const row = (await this.pool.query('SELECT * FROM agent_resources WHERE name=$1', [name])).rows[0];
    if (!row || row.ownership_token !== incarnation || row.runtime_control_token !== incarnation || row.state !== 'ready' || !this.docker.inspect)
      throw new KeeperRefusedError('Ready owned runtime required');
    const runtime = await this.docker.inspect(name);
    const parsedRole = z.enum(['chief-of-staff', 'creative']).safeParse(row.applied_definition?.role);
    if (!parsedRole.success) throw new KeeperRefusedError('This agent has a role the engine no longer runs');
    const role = parsedRole.data;
    const address = String(row.address).split('/')[0];
    // Docker clears a stopped container's IP. Its immutable ownership label still identifies it for
    // quiescence and rollback; only running containers must hold the address. A stopped container may also
    // still carry the image of the release before an update (a change cut off before it started the agent
    // again): it is recreated on the current image before it runs, and verify checks the running one.
    if (runtime.incarnation !== incarnation || runtime.running && !runtime.addresses.includes(address) ||
        runtime.running && runtime.image !== this.config.lifecycle!.imageByRole[role] || requireRunning && !runtime.running)
      throw new KeeperRefusedError('Actual runtime ownership or readiness changed');
    if (requireRunning && (!this.docker.healthy || !await this.docker.healthy(address))) throw new KeeperRefusedError('Runtime health unavailable');
    if (revision !== undefined) {
      const mount = runtime.mounts.filter(m => m.destination === '/run/secrets/notion-token');
      if (revision ? runtime.notionRevision !== revision || mount.length !== 1 || mount[0]!.source !== join(this.config.secretsDir, 'notion-token')
        : mount.length !== 0 || runtime.notionRevision !== null && runtime.notionRevision !== 'disconnected')
        throw new KeeperRefusedError('Actual Notion runtime binding changed');
    }
    return runtime;
  }
  async snapshot(record: CredentialRecord, recovery = false) {
    const consumers = await credentialConsumers(this.pool, this.config, inventoryGrants(record), this.sync?.crmConnection);
    if (consumers.some(c => c.category === 'managed-service' ? !this.sync : c.category !== 'owned-agent' || !c.incarnation)) throw new KeeperRefusedError('Review unsupported credential consumers on the host');
    if (!this.docker.credentialMounts) throw new KeeperRefusedError('Actual credential mount inventory unavailable');
    const mounts = await this.docker.credentialMounts(join(this.config.secretsDir, 'notion-token'));
    if (mounts.some(m => !m.owned || !consumers.some(c => c.name === m.name && c.incarnation === m.incarnation)))
      throw new KeeperRefusedError('Unmanaged credential consumers require host administration');
    const rows = (await this.pool.query(`SELECT d.name,d.definition,d.duties,d.voice,d.hash,d.status,r.address,r.workflow_database,r.ownership_token,r.runtime_control_token,r.applied_definition,r.state,r.pending
      FROM agent_definitions d FULL JOIN agent_resources r ON r.name=d.name ORDER BY d.name`)).rows;
    const doors = (await this.pool.query('SELECT agent,kind,incarnation,revision,applied_revision,applied_connection FROM agent_door_connections ORDER BY agent,kind')).rows;
    const agents = consumers.filter(c => c.category === 'owned-agent');
    for (const c of agents) {
      const row = rows.find(r => r.name === c.name);
      const dir = join(this.config.agentsDir, c.name);
      const loaded = await loadDefinition({ serviceDir: dir, env: { LARES_DEFINITION_DIR: dir } });
      assertDeclarationIntegrity(manifestViewOf(loaded.definition));
      if (!row || loaded.hash !== row.hash || row.hash !== hashOf({ definition: row.definition, dutiesMd: row.duties, voiceMd: row.voice }) ||
          canonical(row.definition) !== canonical(row.applied_definition) || doors.some(d => d.agent === c.name && d.revision !== d.applied_revision))
        throw new KeeperRefusedError('Saved definition, grants or applied connections changed');
      await this.owned(c.name, c.incarnation!, recovery ? undefined : record.activeRevision, !recovery);
    }
    await this.lifecycle.credentialPreflight(agents.map(c => c.name));
    // Not a key fingerprint: only configuration/definition/ownership facts enter this digest.
    const revision = createHash('sha256').update(canonical({ consumers, rows, doors, lifecycle: this.config.lifecycle, inventory: this.config.credentials })).digest('hex');
    return { revision, consumers };
  }
  /** Host recovery only. True when every consumer is stopped (an owned agent with its own incarnation, or the
   * managed Notion sync) and at least one of them was created from another image than this release's: that is what
   * shows an update, and not some other change, moved the inventory digest. */
  async stoppedOnEarlierRelease(consumers: CredentialConsumer[]): Promise<boolean> {
    if (!consumers.length || !this.docker.inspect) return false;
    let earlier = false;
    for (const c of consumers) {
      if (c.category === 'managed-service') {
        if (c.name !== NOTION_SYNC_NAME || !this.sync || !this.docker.serviceInspect) return false;
        const found = await this.docker.serviceInspect(NOTION_SYNC_SERVICE);
        if (found?.running) return false;
        const image = this.config.lifecycle?.services?.notionSyncImage;
        if (found && image && found.image !== image) earlier = true;
        continue;
      }
      if (c.category !== 'owned-agent' || !c.incarnation) return false;
      const row = (await this.pool.query('SELECT applied_definition FROM agent_resources WHERE name=$1', [c.name])).rows[0];
      const role = z.enum(['chief-of-staff', 'creative']).safeParse(row?.applied_definition?.role);
      if (!role.success) return false;
      const runtime = await this.docker.inspect(c.name);
      if (runtime.running || runtime.incarnation !== c.incarnation) return false;
      if (runtime.image !== this.config.lifecycle!.imageByRole[role.data]) earlier = true;
    }
    return earlier;
  }
  async quiesce(name: string, incarnation: string) {
    await this.owned(name, incarnation);
    await this.docker.stop(name);
    if ((await this.owned(name, incarnation)).running) throw new KeeperRefusedError('Credential consumer did not stop');
  }
  // The Notion sync is a consumer like an agent, but it has no incarnation or definition: the keeper stops it
  // before the key file moves, starts it against the new revision (or leaves it off) and then checks the real container.
  async quiesceService() { await this.sync!.quiesce(); }
  async reconcileService(_name: string, _revision: string | null) { await this.sync!.reconcile('keeper'); }
  async verifyService(_name: string, revision: string | null) { await this.sync!.verify(revision); }
  installationBound(name: string) { return this.lifecycle.installationBindsNotion(name); }
  reconcile(name: string, revision: string | null) { return this.lifecycle.reconcileCredential(name, revision); }
  async verify(name: string, incarnation: string, revision: string | null) { await this.owned(name, incarnation, revision, true); }
}
