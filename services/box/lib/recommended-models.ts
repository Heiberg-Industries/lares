/**
 * The model Lares recommends for each job, per vendor. Pinned to a release: it changes only in a new release, never at
 * runtime. An entry is listed only after its vendor's live probe (`packages/agent-kit/tests/live/<vendor>.live.mts`) has passed
 * for it, so `probe.lastPassed` is a date, and `null` means the probe has not run and the entry is NOT offered as recommended.
 * Every model here needs a price in the engine's price table (`SUGGESTED_PRICES` in `ops/budget-commands.py`).
 */
import type { GatewayVendor } from "./gateway-config.js";

export type RecommendedJob = "brain" | "writer" | "utility" | "gate";

export interface RecommendedModel {
  readonly model: string;
  readonly probe: { readonly file: string; readonly lastPassed: string | null };
}

const entry = (vendor: GatewayVendor, model: string): RecommendedModel =>
  ({ model, probe: { file: `packages/agent-kit/tests/live/${vendor}.live.mts`, lastPassed: null } });

export const RECOMMENDED_MODELS: Readonly<Record<GatewayVendor, Readonly<Partial<Record<RecommendedJob, RecommendedModel>>>>> = {
  anthropic: {
    brain: entry("anthropic", "claude-opus-5-5"),
    writer: entry("anthropic", "claude-sonnet-5-5"),
    utility: entry("anthropic", "claude-sonnet-5-5"),
    gate: entry("anthropic", "claude-sonnet-5-5"),
  },
  // OpenAI and Mistral have no recommended model until their probes have passed for it.
  openai: {},
  mistral: {},
};

/** The model offered as "Recommended" for a job on a vendor, or undefined when none has passed its probe. */
export function recommendedModel(vendor: GatewayVendor, job: RecommendedJob): string | undefined {
  const found = RECOMMENDED_MODELS[vendor][job];
  return found && found.probe.lastPassed !== null ? found.model : undefined;
}
