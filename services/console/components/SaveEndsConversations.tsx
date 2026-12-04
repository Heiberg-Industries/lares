import { savingEndsChats } from "@lares/agent-kit/access-view";
import type { AgentDefinition } from "@lares/agent-kit/definition";
import { TakesEffect } from "./TakesEffect";

/**
 * What the owner reads before Save on an agent's pages. A save ends open web chats only when it changes
 * what the agent may use (Lares ADR-0036); an edit to only how the agent talks leaves them running. The
 * rule is agent-kit's `savingEndsChats`, the one the server's access fingerprint uses; this page only
 * advises, and nothing on the server depends on it.
 */
export const SAVE_ENDS_CONVERSATIONS = "Saving ends this agent's open web chats.";
export const SAVE_KEEPS_CONVERSATIONS = "Open chats keep going; new chats use this change.";

/** Shown only for an agent the keeper reports as running: an agent that was never started has no
 *  conversations to end. `running` is the runtime state's own field; unknown shows nothing.
 *  `ends` is a plain answer for a page that already knows it (doors always end chats; delivery is
 *  talk-only); `saved` and `unsaved` are compared by the shared rule. */
export function SaveEndsConversations(p: { running: boolean | null | undefined } & (
  | { ends: boolean }
  | { saved: AgentDefinition; unsaved: AgentDefinition }
)) {
  if (p.running !== true) return null;
  const ends = "ends" in p ? p.ends : savingEndsChats(p.saved, p.unsaved);
  return <TakesEffect text={ends ? SAVE_ENDS_CONVERSATIONS : SAVE_KEEPS_CONVERSATIONS} />;
}
