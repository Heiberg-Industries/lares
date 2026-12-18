/**
 * lib/route-engine.ts — routing engine: scan → group → classify → dedup → proposals.
 *
 * `makeRouteEngine({ crm, classifier, store, clock?, selfHandles? }).scan()` →
 * `Promise<RouteProposal[]>`
 *
 * This is the orchestration core for track routing. It:
 *   1. Reads the last-seen cursor from the store (defaults to 24h ago on first run).
 *   2. Pulls recent message + calendar participants from Twenty.
 *   3. Filters out self-handles and null-personId participants; groups the rest by personId.
 *   4. For each person (sorted for determinism): fetches activity content, classifies, dedups
 *      against already-proposed signals, and applies the mode policy.
 *   5. Advances the cursor to the max createdAt seen before returning.
 *
 * All deps are injected → fully offline-testable (no live Twenty / DB / LLM in tests).
 *
 * NOTE: the engine does NOT call store.recordProposal — the schedule records after it sends,
 * which keeps the engine pure and idempotent. The engine only READS alreadyProposed + advances
 * the cursor.
 *
 * NOTE on graduation seam: v1 only emits "confirm" (confidence >= LOW_CONFIDENCE) or "skip".
 * Future: add an AUTO_CONFIDENCE threshold so high-confidence proposals return "auto" and the
 * schedule executes them directly without a 👍. One constant + one schedule branch; no engine
 * rewrite.
 */

import type { RouteStage, RouteDecision, RouteActivity, OpenOpportunity, RoutedTrack } from "./route-classify.js";
import type { Track } from "@lares/agent-kit/tracks";
import { CRM_HOME, CrmRateLimitedError, isCrmHome } from "@lares/crm";

// ─── Policy constants ─────────────────────────────────────────────────────────

/** Minimum confidence to surface a proposal. Below this → held (not emitted). */
export const LOW_CONFIDENCE = 0.5;

/**
 * Decide the proposal mode from the classifier confidence.
 *
 * v1: below LOW_CONFIDENCE → "skip" (held, not emitted to the schedule).
 *     Otherwise → "confirm" (requires 👍 before any write).
 *
 * Graduation: add a HIGH_CONFIDENCE constant here; confidence >= HIGH_CONFIDENCE → "auto"
 * (the schedule executes the capability directly and appends a daily audit summary).
 */
export function decideProposalMode(confidence: number): "confirm" | "auto" | "skip" {
  if (confidence < LOW_CONFIDENCE) return "skip";
  return "confirm";
  // Future:
  // if (confidence >= HIGH_CONFIDENCE) return "auto";
  // return "confirm";
}

// ─── RouteProposal ────────────────────────────────────────────────────────────

export interface RouteProposal {
  personId: string;
  opportunityId: string | null;
  itemId: string | null;
  home: string | null;
  trackId: string | null;
  stage: RouteStage;
  availableTracks: readonly Pick<RoutedTrack, "home" | "id" | "name">[];
  action: "move" | "create" | "ask" | "console-only";
  question: string | null;
  confidence: number;
  reasoning: string;
  signalRef: string;
  mode: "confirm" | "auto";
  /** Handle of the newest signal participant — used for human-readable proposal names/summaries. */
  personHandle: string;
  /** The person's real name from Twenty, falling back to `personHandle` when Twenty has none —
   *  used for opportunity names ("Acme — Jane Doe", not "Acme — jane@..."). */
  personName: string;
}

// ─── Structural dep types (only the methods used — keeps the engine testable) ─

interface CrmDep {
  listTracks(): Promise<Track[]>;
  listRecentMessageParticipants(sinceIso: string): Promise<Array<{
    personId: string | null;
    messageId: string;
    handle: string;
    role: string;
    createdAt: string;
  }>>;
  listRecentCalendarParticipants(sinceIso: string): Promise<Array<{
    personId: string | null;
    calendarEventId: string;
    handle: string;
    isOrganizer: boolean;
    createdAt: string;
  }>>;
  getMessage(id: string): Promise<{ subject: string; text: string; receivedAt: string }>;
  getCalendarEvent(id: string): Promise<{ title: string; description: string; startsAt: string }>;
  listOpportunitiesForPerson(personId: string): Promise<Array<{ id: string; name: string; stage: string; brand: string }>>;
  getPersonName(personId: string): Promise<string | null>;
}

interface ClassifierDep {
  classify(input: { activity: RouteActivity[]; openOpportunities: OpenOpportunity[]; tracks: readonly RoutedTrack[]; personId?: string }): Promise<RouteDecision>;
}

interface VaultTracksDep {
  listTracks(): Promise<RoutedTrack[]>;
  listOpenItemsForPerson(personId: string): Promise<OpenOpportunity[]>;
}

interface StoreDep {
  getCursor(): Promise<string | null>;
  setCursor(iso: string): Promise<void>;
  alreadyProposed(args: { personId: string; signalRef: string }): Promise<boolean>;
  /** Any proposal for this person AND brand since `sinceIso` — the cool-down's memory. */
  proposedSince(args: { personId: string; home: string; trackId: string; sinceIso: string }): Promise<boolean>;
}

// ─── Discriminated participant union ──────────────────────────────────────────

type MsgParticipant = {
  kind: "email";
  personId: string;
  messageId: string;
  handle: string;
  createdAt: string;
};

type CalParticipant = {
  kind: "meeting";
  personId: string;
  calendarEventId: string;
  handle: string;
  createdAt: string;
};

type Participant = MsgParticipant | CalParticipant;

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * One proposal per person and brand per fourteen days. Every daily digest email is a NEW
 * message id, so the per-(person, signal) dedup alone let the same person re-surface every
 * morning (one contact: 09-05, 09-06, 09-07). A card the owner cancels leaves no trace the engine can
 * read (the HITL decline never reaches the store), so the cool-down runs from the PROPOSAL,
 * not from the decision — the only event the engine itself records.
 */
export const PROPOSAL_COOLDOWN_DAYS = 14;

function domainOf(handle: string): string {
  const at = handle.lastIndexOf("@");
  return at === -1 ? "" : handle.slice(at + 1).toLowerCase();
}

/** What one scan produced. `deferredReason` is set when the CRM's rate limit stopped the scan
 *  early: `proposals` are the complete ones found before it, and the cursor was left just before
 *  the first unprocessed person so the next scan resumes there. */
export interface ScanResult {
  proposals: RouteProposal[];
  deferredReason: string | null;
}

export function makeRouteEngine(deps: {
  crm: CrmDep;
  vault?: VaultTracksDep;
  classifier: ClassifierDep;
  store: StoreDep;
  clock?: () => Date;
  selfHandles?: string[];
  /** The org's own email domains (orgs.domains) — colleagues and the org's own product
   *  senders are never prospects. Per-install data; empty = no exclusion, as before. */
  internalDomains?: string[];
}) {
  const { crm, classifier, store } = deps;
  const clock = deps.clock ?? (() => new Date());
  const selfHandlesLower = new Set((deps.selfHandles ?? []).map((h) => h.toLowerCase()));
  const internalDomains = new Set((deps.internalDomains ?? []).map((d) => d.trim().toLowerCase()).filter((d) => d !== ""));

  return {
    async scan(): Promise<RouteProposal[]> {
      return (await this.scanDetailed()).proposals;
    },

    async scanDetailed(): Promise<ScanResult> {
      // 1. Determine the scan window start
      const storedCursor = await store.getCursor();
      const since: string = storedCursor ?? (() => {
        const d = new Date(clock().getTime() - 24 * 60 * 60 * 1000);
        return d.toISOString();
      })();

      // Track definitions and step order come from Twenty metadata on every scan (briefly cached
      // by the adapter); purpose and won/lost stages come from the owner's CRM field choices.
      const [twentyTracks, vaultTracks] = await Promise.all([crm.listTracks(), deps.vault?.listTracks() ?? Promise.resolve([])]);
      // A pipeline whose won and lost stages are not chosen is never routed or proposed.
      const tracks: RoutedTrack[] = [...twentyTracks.filter((track) => track.closingSteps.length > 0).map((track) => ({ ...track, home: CRM_HOME })), ...vaultTracks];
      if (tracks.length === 0) return { proposals: [], deferredReason: null };

      // 2. Pull recent participants from both channels
      let rawMsg: Awaited<ReturnType<CrmDep["listRecentMessageParticipants"]>>;
      let rawCal: Awaited<ReturnType<CrmDep["listRecentCalendarParticipants"]>>;
      try {
        [rawMsg, rawCal] = await Promise.all([
          crm.listRecentMessageParticipants(since),
          crm.listRecentCalendarParticipants(since),
        ]);
      } catch (err) {
        // Nothing read yet, nothing processed: leave the cursor where it is.
        if (err instanceof CrmRateLimitedError) return { proposals: [], deferredReason: err.message };
        throw err;
      }

      // Build unified list, tracking max createdAt across all pulled participants
      let maxCreatedAt: string | null = null;

      function trackMax(iso: string) {
        if (!maxCreatedAt || iso > maxCreatedAt) maxCreatedAt = iso;
      }

      const participants: Participant[] = [];

      let skippedInternal = 0;

      for (const p of rawMsg) {
        trackMax(p.createdAt);
        if (p.personId === null) continue;
        if (selfHandlesLower.has(p.handle.toLowerCase())) continue;
        if (internalDomains.has(domainOf(p.handle))) { skippedInternal += 1; continue; }
        participants.push({
          kind: "email",
          personId: p.personId,
          messageId: p.messageId,
          handle: p.handle,
          createdAt: p.createdAt,
        });
      }

      for (const p of rawCal) {
        trackMax(p.createdAt);
        if (p.personId === null) continue;
        if (selfHandlesLower.has(p.handle.toLowerCase())) continue;
        if (internalDomains.has(domainOf(p.handle))) { skippedInternal += 1; continue; }
        participants.push({
          kind: "meeting",
          personId: p.personId,
          calendarEventId: p.calendarEventId,
          handle: p.handle,
          createdAt: p.createdAt,
        });
      }

      // 3. Group remaining participants by personId
      if (skippedInternal > 0) {
        console.info(`track-routing: skipped ${skippedInternal} participant(s) on the org's own domains`);
      }

      const byPerson = new Map<string, Participant[]>();
      for (const p of participants) {
        const group = byPerson.get(p.personId);
        if (group) {
          group.push(p);
        } else {
          byPerson.set(p.personId, [p]);
        }
      }

      // 4. Process each person deterministically: OLDEST signal first (ties by personId). Time order
      // is what lets a rate-limit stop leave a correct cursor: everyone before the stop is done,
      // everyone from the stop on has a first signal at or after the stopped person's.
      const earliest = (id: string) => byPerson.get(id)!.reduce((m, p) => (p.createdAt < m ? p.createdAt : m), "\uffff");
      const personIds = [...byPerson.keys()].sort((a, b) => {
        const ea = earliest(a);
        const eb = earliest(b);
        return ea < eb ? -1 : ea > eb ? 1 : a < b ? -1 : a > b ? 1 : 0;
      });
      const proposals: RouteProposal[] = [];
      let askedForClarification = false;

      for (const personId of personIds) {
        const group = byPerson.get(personId)!;
        try {
          // a. Build activity array from this person's participants
          const activity: RouteActivity[] = [];

          for (const p of group) {
            if (p.kind === "email") {
              const msg = await crm.getMessage(p.messageId);
              activity.push({
                personHandle: p.handle,
                kind: "email",
                subject: msg.subject,
                body: msg.text.slice(0, 2000),
                at: msg.receivedAt,
              });
            } else {
              const evt = await crm.getCalendarEvent(p.calendarEventId);
              activity.push({
                personHandle: p.handle,
                kind: "meeting",
                subject: evt.title,
                body: (evt.description || "").slice(0, 2000),
                at: evt.startsAt,
              });
            }
          }

          // b. Fetch open opportunities
          const [twentyItems, vaultItems] = await Promise.all([
            crm.listOpportunitiesForPerson(personId),
            deps.vault?.listOpenItemsForPerson(personId) ?? Promise.resolve([]),
          ]);
          const openOpportunities: OpenOpportunity[] = [
            // A deal in a pipeline that is not routed (its won and lost stages are not chosen) is left out entirely.
            ...twentyItems
              .filter((item) => tracks.some((track) => track.home === CRM_HOME && track.id === item.brand))
              .map((item) => ({ id: item.id, name: item.name, stage: item.stage, home: CRM_HOME, trackId: item.brand })),
            ...vaultItems,
          ];

          // c. Classify
          const decision: RouteDecision = await classifier.classify({ activity, openOpportunities, tracks, personId });

          if (decision.action === "none") {
            continue;
          }

          // d. Determine signalRef — newest participant for this person (max createdAt)
          let newestParticipant: Participant = group[0]!;
          for (const p of group) {
            if (p.createdAt > newestParticipant.createdAt) newestParticipant = p;
          }
          const signalRef = newestParticipant.kind === "email"
            ? `msg:${newestParticipant.messageId}`
            : `cal:${newestParticipant.calendarEventId}`;

          // e. Dedup check
          if (await store.alreadyProposed({ personId, signalRef })) {
            continue;
          }

          // f. Reconcile the classifier's action against the ACTUAL open-opportunity list —
          // the code, not the LLM, decides create-vs-move. A matching open opp for the brand
          // always means "move" (duplicate guard: a hallucinated "create" would otherwise put
          // a second card in the pipeline); no matching opp always means "create".
          if (decision.action === "ask") {
            if (askedForClarification) continue;
            askedForClarification = true;
            proposals.push({personId, opportunityId:null,itemId:null,home:null,trackId:null,stage:"",availableTracks:tracks.map(({home,id,name})=>({home,id,name})),
              action:"ask",question:decision.question,confidence:decision.confidence,reasoning:decision.reasoning,signalRef,mode:"confirm",personHandle:newestParticipant.handle,
              personName:(await crm.getPersonName(personId))??newestParticipant.handle});
            continue;
          }
          if (!decision.home || !decision.trackId || !decision.stage) continue;
          const cooldownSince = new Date(clock().getTime() - PROPOSAL_COOLDOWN_DAYS * 24 * 60 * 60 * 1000).toISOString();
          if (await store.proposedSince({ personId, home: decision.home, trackId: decision.trackId, sinceIso: cooldownSince })) continue;

          const selectedTrack = tracks.find((track) => track.home === decision.home && track.id === decision.trackId);
          if (!selectedTrack || !selectedTrack.steps.includes(decision.stage)) continue;
          const matchingOpp = openOpportunities.find((o) => o.home === decision.home && o.trackId === decision.trackId);
          const action: "move" | "create" | "console-only" = decision.home.startsWith("vault:") ? "console-only" : matchingOpp ? "move" : "create";
          const opportunityId: string | null = matchingOpp && isCrmHome(matchingOpp.home) ? matchingOpp.id : null;
          const itemId: string | null = matchingOpp?.id ?? null;

          // A move is only ever forward. The classifier sees the open opportunity but reasons
          // from the activity ("a reply on the thread") and can name an EARLIER stage; applying
          // that would quietly lose the qualification (Ledgerly: QUALIFIED → CONTACTED).
          if (matchingOpp) {
            const current = selectedTrack.steps.indexOf(matchingOpp.stage);
            const proposed = selectedTrack.steps.indexOf(decision.stage);
            if (current < 0 || proposed <= current || selectedTrack.closingSteps.includes(matchingOpp.stage)) continue;
          }

          // g. Apply mode policy
          const mode = decideProposalMode(decision.confidence);
          if (mode === "skip") {
            continue;
          }

          // h. Resolve the person's display name — only for proposals that actually emit,
          // so held/deduped signals never cost the extra Twenty read.
          const personName = (await crm.getPersonName(personId)) ?? newestParticipant.handle;

          proposals.push({
            personId,
            opportunityId,
            itemId,
            home: decision.home,
            trackId: decision.trackId,
            stage: decision.stage,
            availableTracks: tracks.map(({ home, id, name }) => ({ home, id, name })),
            action,
            question: null,
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            signalRef,
            mode,
            personHandle: newestParticipant.handle,
            personName,
          });
      
        } catch (err) {
          if (!(err instanceof CrmRateLimitedError)) throw err;
          // Stop here. This person (and everyone after) is unprocessed: put the cursor just before
          // their first signal (`createdAt[gt]` is exclusive), never before where it already was.
          // Earlier people are not lost: a recorded proposal is deduped, the rest are simply re-read.
          const resume = new Date(Date.parse(earliest(personId)) - 1).toISOString();
          await store.setCursor(resume > since ? resume : since);
          console.warn(`track-routing: CRM rate limit reached; deferring ${personIds.length - personIds.indexOf(personId)} of ${personIds.length} person(s) to the next pass`);
          return { proposals, deferredReason: err.message };
        }
      }

      // 5. Advance the cursor — always, even when no proposals were emitted. Deliberate
      // ordering: cursor advances here in scan() BEFORE the schedule records proposals, so a
      // crash mid-tick drops a proposal rather than risking a re-nag (prefer-drop-over-double-nag).
      await store.setCursor(maxCreatedAt ?? clock().toISOString());

      return { proposals, deferredReason: null };
    },
  };
}
