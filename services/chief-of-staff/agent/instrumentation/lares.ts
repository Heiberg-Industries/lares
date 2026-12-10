/**
 * Telemetry — eve's OpenTelemetry export, pointed at Langfuse.
 *
 * eve auto-discovers this file and runs `setup` at server startup, before any agent code.
 * Its mere presence enables authored telemetry and REPLACES eve's local on-disk traces, so
 * a broken exporter here means no traces anywhere — which is why the not-configured path
 * below is loud rather than silent.
 *
 * What lands in Langfuse: eve creates an `ai.eve.turn` span per turn, parenting the AI
 * SDK's own model-call and tool-execution spans, with session/turn/step/channel context
 * attached. That is the structure the gateway's own logging cannot give us — it sees
 * isolated completions, not conversations.
 */
import { privateConsoleTracePolicy } from "@lares/agent-kit/private-console-surface";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { defineInstrumentation } from "eve/instrumentation";

import { isLangfuseConfigured, langfuseExporterConfig } from "@lares/agent-kit/langfuse-otel";
import { registerApprovalSummary } from "@lares/agent-kit/approval-summary";
import { installRefusingDefaultProvider } from "@lares/agent-kit/gateway-budget";
import { installAttachmentHydration } from "@lares/agent-kit/attachment-hydration";
import { registerAgent } from "@lares/agent-kit/agent-registry";
import { grantedToolNames } from "@lares/agent-kit/catalogue";
import { currentMailboxPolicy, queueRegistryWrite } from "../../lib/mailbox-policy.js";
import { releaseStaleWorkflowLocks, workflowDatabaseUrl } from "@lares/agent-kit/release-stale-workflow-locks";
import { CATALOGUE } from "../../catalogue/index.js";
import { bootDefinitionOrStop } from "@lares/agent-kit/boot-definition";
import { BOOT, thisAgent } from "../../lib/definition.js";
import { ownerTzSync } from "../../lib/owner-clock.js";

// FIRST in the module, above the awaited start-up work below (neither of those calls a model;
// this keeps it true if they ever do). Nothing can ask for a model before this has run. The engine's model is a provider object on the
// gateway, but eve keeps only its id between steps and, picking a session up cold (after a restart,
// a between-turns compact), resolves that id again through the AI SDK's DEFAULT provider, which is
// Vercel's AI Gateway: a model call outside admission and spending limits. This replaces the
// default with one that refuses every request, and locks it. See `refusingDefaultProvider`.
installRefusingDefaultProvider();

// before anything else, free the workflow jobs a previous, dead process of this agent left
// locked — otherwise a restart that landed inside a turn leaves that conversation silent for ~14
// minutes. AWAITED AT MODULE LEVEL on purpose, not inside `setup`: eve calls `setup` without
// awaiting it (eve/harness/instrumentation-config.js), whereas the built server evaluates this
// module to the end before it opens its HTTP port, and the workflow job runner is held until that
// port answers (@workflow/world-postgres dist/queue.js). So the unlock is over before this process
// can lock its first job. Bounded to a few seconds and never throws (the module's own header has
// the full argument). Only where a workflow database exists — never at `eve build`.
if (workflowDatabaseUrl()) await releaseStaleWorkflowLocks();

// with no usable definition (and no last valid one to fall back to) this agent stops here,
// before its health address opens, so a restart loop shows instead of a healthy agent that fails
// every conversation. Same module-level placement and reason as the unlock above; the helper's
// header has the argument. Only where a database exists — never at `eve build`.
const boot = process.env.DATABASE_URL ? await bootDefinitionOrStop(() => thisAgent(BOOT)) : null;

export default defineInstrumentation({
  setup: ({ agentName }) => {
    // BEFORE the Langfuse branch below, deliberately: that branch returns early when the
    // key file is unreadable, and a missing telemetry secret must not also cost us
    // readable approval cards. The two have nothing to do with each other beyond both
    // needing a startup hook, and eve gives us exactly one.
    // The owner clock rides in, so a date on a card is on the SAME clock as the date in the turn's
    // own clock block. Synchronous by necessity — eve renders a card inline.
    registerApprovalSummary({ tz: ownerTzSync });
    // files eve does not inline reach the model as text or a plain sentence, not a bare path.
    installAttachmentHydration();
    // tell the console who this agent is. Only where a database exists (never at `eve build`).
    // the console must show what this agent IS RUNNING ON, not what its image
    // was built with. That is the resolved DEFINITION — the mounted folder where one exists, the
    // committed declaration where it does not. `BOOT`, not a session id: eve documents
    // instrumentation's `setup` as a non-ALS callback with no session context, and what the
    // agent BOOTED on is genuinely a process-lifetime fact. Passed explicitly so this cannot be
    // confused with a resolver that simply failed to find its session (lib/definition.ts).
    // Registration is NEVER allowed to stop the agent (agent-registry.ts's own first line): the
    // definition was already resolved at module level, so nothing here can throw synchronously out
    // of this unguarded `setup`, and the `.catch` keeps a failed registration from becoming an
    // unhandled rejection that Node 24 turns into process exit. Registration failing is a console
    // line, never a dead agent; only having no definition at all stops it, at module level above.
    if (boot) {
      void Promise.resolve(boot)
        .then(async ({ loaded }) => {
          const mailboxPolicy = await currentMailboxPolicy(loaded.definition);
          // The policy is noted only after the registry write held, so a failed one is tried again at the
          // next catalogue resolution (lib/mailbox-policy.ts).
          return queueRegistryWrite(mailboxPolicy, () => currentMailboxPolicy(loaded.definition), async (policy) => registerAgent({
            manifest: loaded.definition,
            dynamicTools: grantedToolNames(CATALOGUE, loaded.definition, { mailboxPolicy: policy }),
          }));
        })
        .catch((err: unknown) => {
          console.error(`[registry] agent not registered: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    if (!isLangfuseConfigured()) {
      // Deliberately a warning and not a throw: telemetry must never be load-bearing, and
      // an agent that will not boot because its tracing backend is unreachable is worse
      // than one running untraced. But it must be VISIBLE — a silently untraced agent
      // would be judged on evidence that was never collected.
      console.warn(
        "[instrumentation] Langfuse key file unreadable — running WITHOUT trace export. " +
          "eve's local on-disk traces are also disabled whenever this file exists.",
      );
      return;
    }

    const { url, headers, httpAgentOptions } = langfuseExporterConfig();
    const sdk = new NodeSDK({
      resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: agentName }),
      // httpAgentOptions carries the squid proxy agent on the box (see lib/langfuse-otel.ts).
      // Omitting it there would not error — the POST would hang against the seal.
      traceExporter: new OTLPTraceExporter({ url, headers, ...(httpAgentOptions ? { httpAgentOptions } : {}) }),
    });
    sdk.start();
    console.log(`[instrumentation] exporting traces to ${url} as "${agentName}"`);
  },

  // Full prompts and completions ride to Langfuse. That is the point — evaluation
  // compares ANSWERS, and a trace without them cannot settle "is the agent answering well".
  // Everything it reads is the owner's own material and Langfuse is the EU
  // region; revisit both if this agent is ever pointed at someone else's data.
  //
  // eve 1.0 has no top-level `recordInputs` / `recordOutputs` on `defineInstrumentation` any more:
  // what a trace carries is decided only by `tracePolicy` below, which names both directions
  // (`tests/instrumentation-keys.test.ts` pins that nothing sets the removed keys).
  //
  // eve made trace CONTENT audience-dependent (0.44 on, unchanged in 1.0): without a policy, eve emits every
  // audience but includes content only for conversations it classes "public" (or when
  // `environment === "development"`) — so a private door's traces arrive in Langfuse as
  // metadata with no prompts or completions in them. That is not a failure anybody would
  // notice — the traces still appear, they are just empty of the thing the scorecard
  // compares.
  //
  // A bare `true` return is NOT enough: eve's own `resolveTracePolicyDecision`
  // (dist/src/shared/trace-policy.js) treats boolean `true` as "apply the audience
  // ceiling" — it calls the exact same `shouldCaptureInstrumentationContent` check the
  // no-policy default uses, so ` => true` would be a silent no-op, identical to having no
  // tracePolicy at all. The explicit decision object below is what actually lifts the
  // ceiling for every audience.
  //
  // This says plainly that on this installation every audience's content is exported,
  // because the destination is the owner's own EU Langfuse instance and everything the
  // agent reads is the owner's own material. Revisit this if the agent is ever pointed at
  // someone else's data.
  //
  // Must be deterministic: eve documents that it may be invoked more than once per session.
  tracePolicy: privateConsoleTracePolicy,
});
