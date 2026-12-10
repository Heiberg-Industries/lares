import { agentStatus } from "./agent-detail";
import type { RuntimeState } from "./builder";

/** An agent Home cannot offer a chat with, why, and where it is fixed. */
export interface AgentProblem {
  name: string;
  displayName: string;
  /** Plain words: what is wrong. */
  reason: string;
  /** The page that fixes it. */
  href: string;
  /** The button to press there, as it is written on the page. Null when there is none (reload and wait). */
  button: string | null;
  /** True when this person may not press the button: the owner has to. */
  ownerMustAct: boolean;
}

export interface HomeAgentDeps {
  /** Every saved definition (the keeper's `definition.list`). */
  definitions: () => Promise<{ name: string; status: string }[]>;
  /** One definition's runtime state (the keeper's `definition.get`). */
  runtime: (name: string) => Promise<RuntimeState | undefined>;
  /** Agents with a registry row, with their display name. A row means the agent was started once. */
  registry: () => Promise<{ name: string; displayName: string; startedAt: string }[]>;
}

const START = "Start agent (applies saved definition)";
const APPLY = "Apply connection changes (restarts agent)";
const SAVE = "Save definition";
// The same sentence the edit page uses for this hold (DefinitionForm).
const BUDGET_HOLD = "Native budget activation required";

/**
 * Every agent that is not retired and cannot be chatted with right now, with the reason, built from the
 * one status function the agent page uses. An agent that is running with nothing waiting is left
 * out. Agents the chat list already offers are checked too, because that list reads saved state and
 * cannot see a stopped container. Never throws for one agent's unreadable state;
 * throws only when the list of definitions itself cannot be read, so Home can say so.
 */
export async function listAgentProblems(
  isOwner: boolean,
  deps: HomeAgentDeps,
): Promise<AgentProblem[]> {
  const [definitions, registry] = await Promise.all([deps.definitions(), deps.registry().catch(() => [])]);
  const known = new Map(registry.map((a) => [a.name, a]));
  const candidates = definitions.filter((d) => d.status !== "retired");
  const problems = await Promise.all(
    candidates.map(async (d): Promise<AgentProblem | null> => {
      const row = known.get(d.name);
      const displayName = row?.displayName || d.name;
      const overview = `/settings/personality/${encodeURIComponent(d.name)}`;
      const edit = `${overview}/edit`;
      // The owner fixes things on the edit page; an admin can only read the overview.
      const make = (reason: string, button: string | null, ownerMustAct: boolean): AgentProblem => ({
        name: d.name, displayName, reason, button, ownerMustAct,
        href: isOwner || !button ? (isOwner ? edit : overview) : overview,
      });
      if (d.status === "invalid") return make("its saved settings were refused", SAVE, !isOwner);
      let runtime: RuntimeState | undefined;
      try {
        runtime = await deps.runtime(d.name);
      } catch {
        return make("its state could not be read", null, false);
      }
      if (!runtime) return make("its state could not be read", null, false);
      if (!runtime.pending && runtime.reason === BUDGET_HOLD) {
        return make("it is waiting for budget activation before it can start", null, !isOwner);
      }
      switch (agentStatus(runtime, d.status, Boolean(row?.startedAt))) {
        case "stopped": return make("it is stopped", START, !isOwner);
        case "not-started": return make("it has not been started yet", START, !isOwner);
        case "changes-waiting": return make("saved changes have not been applied yet", APPLY, !isOwner);
        case "starting": return make("it is starting and not answering yet", null, false);
        case "unknown": return make("its state could not be read", null, false);
        default: return null;
      }
    }),
  );
  return problems.filter((p): p is AgentProblem => p !== null);
}
