import { defineHook } from "eve/hooks";
import { observeTurnActivity } from "@lares/agent-kit/turn-activity";

// Marks a turn open when it starts and closed when it settles or pauses, so the keeper can let a reply in
// progress finish before it restarts this agent. It never throws: eve fails the running turn when a hook does.
export default defineHook({
  events: {
    "*": async (event, ctx) => {
      try { observeTurnActivity(event, ctx); } catch { /* optional work */ }
    },
  },
});
