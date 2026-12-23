/**
 * The neutral stack's model gateway (LiteLLM): the four chat purposes, no telemetry, the local cost map. By default all
 * four serve the one model; an installation may name its own model for the writer, utility or gate purpose. An
 * installation that names an embedding model and its address also gets a fifth alias, `<prefix>-embed`, served with its own
 * provider key. The provider keys and the proxy's own master key are NEVER literal here — all are `os.environ/…`
 * references LiteLLM itself resolves at container start, per LiteLLM's documented config format.
 * The actual secret files reach those environment variables via `images/gateway-runtime/start.sh`.
 */
import { stringify } from "yaml";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "@lares/agent-kit/definition-model";

/** The vendors a job may use. The first two are all a version 1 profile can name. */
export const GATEWAY_VENDORS = ["anthropic", "openai", "mistral"] as const;
export type GatewayVendor = (typeof GATEWAY_VENDORS)[number];
const DEFAULT_BASE_URLS: Readonly<Record<GatewayVendor, string>> = {
  openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com", mistral: "https://api.mistral.ai/v1",
};

/** The chat purposes that may name a model of their own. The brain's model is `providerModel`. */
export const PURPOSE_MODEL_PURPOSES = ["writer", "utility", "gate"] as const;
export type PurposeModelPurpose = (typeof PURPOSE_MODEL_PURPOSES)[number];

export interface GatewayConfigOptions {
  /** The brain alias — LARES_MODEL_ALIAS's value, "lares-brain" by install.sh's own default.
   *  Its `-brain` suffix is removed to get the installation's prefix; the writer, utility and gate
   *  aliases are served under that same prefix. */
  readonly alias: string;
  /** The provider+model LiteLLM routes that alias to, e.g. "anthropic/claude-sonnet-4-5". A
   *  release-pinned value — this file does not choose it. */
  readonly providerModel: string;
  /** Explicit HTTPS upstream for a reviewed profile (including isolated CI providers). */
  readonly providerBaseUrl?: string;
  /** A model of its own for a purpose, as "<provider>/<model>". On the brain's provider it only changes the model; on
   *  another vendor it moves that purpose to that vendor, which then needs a key of its own (`vendorKeyEnv`).
   *  A purpose that is absent, or names the brain's model, is served by the brain's model. */
  readonly purposeModels?: Readonly<Partial<Record<PurposeModelPurpose, string>>>;
  /** An embedding model, served as `<prefix>-embed` over the OpenAI-compatible embeddings wire. It has its own address and
   *  its own provider key, so it does not have to share the chat provider. Absent means no embedding alias. */
  readonly embedding?: GatewayEmbeddingOptions;
}

export interface GatewayEmbeddingOptions {
  /** The provider's bare model name, for example "mistral-embed". */
  readonly model: string;
  /** Explicit HTTPS base URL, written with the version path the provider documents, and no trailing slash. */
  readonly baseUrl: string;
  /** The longest single input, in tokens, the model accepts. Defaults to DEFAULT_EMBED_MAX_INPUT_TOKENS. */
  readonly maxInputTokens?: number;
}

/** What the reviewed default embedding model accepts per input. */
export const DEFAULT_EMBED_MAX_INPUT_TOKENS = 8192;
/** The most inputs one embeddings call may carry. */
export const EMBED_MAX_INPUTS = 32;

/** The chat purposes this gateway always serves. The embedding alias is added only when one is configured. */
const SERVED_PURPOSES = ["brain", ...PURPOSE_MODEL_PURPOSES] as const;

const MODEL_NAME = /^[A-Za-z0-9_.:-]{1,160}$/;

const settingName = (purpose: PurposeModelPurpose) => `LARES_MODEL_${purpose.toUpperCase()}`;

/** The one place the optional per-purpose settings are read from installation.env. `settings` holds the file's
 *  values by name. A value equal to the brain's model is dropped: it is the default, and
 *  keeping it out keeps the rendered config and profile byte-identical to an installation that never set it. */
export function gatewayOptionsFromSettings(settings: Readonly<Record<string, string | undefined>>): GatewayConfigOptions {
  const alias = settings.LARES_MODEL_ALIAS, providerModel = settings.LARES_MODEL;
  if (!alias || !providerModel) throw new Error("LARES_MODEL_ALIAS and LARES_MODEL must both be set to describe the gateway.");
  const purposeModels: Partial<Record<PurposeModelPurpose, string>> = {};
  for (const purpose of PURPOSE_MODEL_PURPOSES) {
    const value = settings[settingName(purpose)];
    if (value === undefined || value === providerModel) continue;
    purposeModels[purpose] = value;
  }
  const embedding = embeddingFromSettings(settings);
  return {
    alias, providerModel,
    ...(Object.keys(purposeModels).length ? { purposeModels } : {}),
    ...(embedding ? { embedding } : {}),
  };
}

function embeddingFromSettings(settings: Readonly<Record<string, string | undefined>>): GatewayEmbeddingOptions | undefined {
  const model = settings.LARES_EMBED_MODEL, baseUrl = settings.LARES_EMBED_BASE_URL, tokens = settings.LARES_EMBED_MAX_INPUT_TOKENS;
  if (model === undefined && baseUrl === undefined && tokens === undefined) return undefined;
  if (!model || !baseUrl) throw new Error("LARES_EMBED_MODEL and LARES_EMBED_BASE_URL must be set together to describe the embedding model.");
  let maxInputTokens: number | undefined;
  if (tokens !== undefined) {
    if (!/^[1-9][0-9]{0,6}$/.test(tokens)) throw new Error("LARES_EMBED_MAX_INPUT_TOKENS must be a whole number of tokens.");
    maxInputTokens = Number(tokens);
  }
  return { model, baseUrl, ...(maxInputTokens === undefined ? {} : { maxInputTokens }) };
}

/** The checked embedding block of the profile, or undefined when none is configured. */
function embeddingProfile(opts: GatewayConfigOptions, prefix: string) {
  const embedding = opts.embedding;
  if (!embedding) return undefined;
  if (!MODEL_NAME.test(embedding.model)) throw new Error("LARES_EMBED_MODEL is not a usable model name.");
  let url: URL;
  try { url = new URL(embedding.baseUrl); } catch { throw new Error("The embedding provider must use an explicit HTTPS base URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || embedding.baseUrl.endsWith("/"))
    throw new Error("The embedding provider must use an explicit HTTPS base URL.");
  const maxInputTokens = embedding.maxInputTokens ?? DEFAULT_EMBED_MAX_INPUT_TOKENS;
  if (!Number.isInteger(maxInputTokens) || maxInputTokens < 1 || maxInputTokens > 1_000_000)
    throw new Error("LARES_EMBED_MAX_INPUT_TOKENS must be a whole number of tokens.");
  return {
    alias: `${prefix}-embed`, provider: "openai", model: embedding.model, providerBaseUrl: embedding.baseUrl,
    maxInputs: EMBED_MAX_INPUTS, maxInputTokens,
  };
}

/** The environment variable the gateway reads a vendor's key from when the vendor is not the brain's. The brain's own vendor uses
 *  the main key, LARES_MODEL_PROVIDER_KEY. */
export const vendorKeyEnv = (vendor: GatewayVendor) => `LARES_${vendor.toUpperCase()}_PROVIDER_KEY`;
/** The secret file name for a vendor's extra key (the main key is `model-provider-key`). */
export const vendorKeySecret = (vendor: GatewayVendor) => `${vendor}-provider-key`;

/** Each purpose that really differs from the brain: a model on the brain's own provider, or a route to another vendor. */
function ownPurposes(opts: GatewayConfigOptions, provider: string) {
  const sameVendor: Partial<Record<PurposeModelPurpose, string>> = {};
  const otherVendor: Partial<Record<PurposeModelPurpose, { provider: GatewayVendor; model: string }>> = {};
  for (const purpose of PURPOSE_MODEL_PURPOSES) {
    const value = opts.purposeModels?.[purpose];
    if (value === undefined || value === opts.providerModel) continue;
    const slash = value.indexOf("/");
    const vendor = value.slice(0, slash);
    if (slash < 1 || !(GATEWAY_VENDORS as readonly string[]).includes(vendor))
      throw new Error(`${settingName(purpose)} must be written as <vendor>/<model>, where the vendor is one of ${GATEWAY_VENDORS.join(", ")}.`);
    const model = value.slice(slash + 1);
    if (!MODEL_NAME.test(model)) throw new Error(`${settingName(purpose)} is not a usable model name.`);
    if (vendor === provider) sameVendor[purpose] = model;
    else otherVendor[purpose] = { provider: vendor as GatewayVendor, model };
  }
  return { sameVendor, otherVendor };
}

/** The vendors, other than the brain's, whose key file the gateway must be given. In a fixed order. */
export function extraVendors(opts: GatewayConfigOptions): GatewayVendor[] {
  const slash = opts.providerModel.indexOf("/");
  const { otherVendor } = ownPurposes(opts, opts.providerModel.slice(0, slash));
  const used = new Set(Object.values(otherVendor).map(route => route.provider));
  return GATEWAY_VENDORS.filter(vendor => used.has(vendor));
}

/** Bounds capabilities, not prices. Admission authority/pricing/recovery is separate. */
export function gatewayAdmissionProfile(opts: GatewayConfigOptions) {
  if (!opts.alias.endsWith("-brain") || opts.alias === "-brain")
    throw new Error("The model alias must end in -brain (for example lares-brain).");
  const slash = opts.providerModel.indexOf("/");
  const provider = opts.providerModel.slice(0, slash), model = opts.providerModel.slice(slash + 1);
  if (!(GATEWAY_VENDORS as readonly string[]).includes(provider) || !MODEL_NAME.test(model))
    throw new Error("This gateway admission profile requires a reviewed Anthropic, OpenAI or Mistral target.");
  const providerBaseUrl = opts.providerBaseUrl ?? DEFAULT_BASE_URLS[provider as GatewayVendor];
  const url = new URL(providerBaseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || providerBaseUrl.endsWith("/"))
    throw new Error("The gateway provider must use an explicit HTTPS base URL.");
  const prefix = opts.alias.slice(0, -"-brain".length);
  const { sameVendor: own, otherVendor } = ownPurposes(opts, provider);
  const routes = Object.fromEntries(PURPOSE_MODEL_PURPOSES.flatMap(purpose => {
    const to = otherVendor[purpose];
    return to === undefined ? [] : [[`${prefix}-${purpose}`, { provider: to.provider, model: to.model, providerBaseUrl: DEFAULT_BASE_URLS[to.provider] }]];
  }));
  // Version 2 exists only for what version 1 cannot say: a Mistral brain, or a job on another vendor.
  const version = provider === "mistral" || Object.keys(routes).length ? 2 : 1;
  const embedding = embeddingProfile(opts, prefix);
  const purposeModels = Object.fromEntries(PURPOSE_MODEL_PURPOSES.flatMap(purpose =>
    own[purpose] === undefined ? [] : [[`${prefix}-${purpose}`, own[purpose]]]));
  return {
    version, provider, model, providerBaseUrl,
    aliases: [...SERVED_PURPOSES.map(purpose => `${prefix}-${purpose}`), ...(embedding ? [embedding.alias] : [])],
    maxBodyBytes: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    // Only present when a purpose has a model of its own, so every other installation keeps its reviewed profile unchanged.
    ...(Object.keys(purposeModels).length ? { purposeModels } : {}),
    ...(Object.keys(routes).length ? { routes } : {}),
    // Only present when an embedding model is configured, for the same reason.
    ...(embedding ? { embedding } : {}),
  };
}

/** Renders LiteLLM's config.yaml. Refuses an alias that does not end in `-brain`. */
export function renderGatewayConfig(opts: GatewayConfigOptions): string {
  if (!opts.alias.endsWith("-brain") || opts.alias === "-brain")
    throw new Error(
      `The model alias "${opts.alias}" must end in -brain (for example lares-brain): the writer, utility and gate names are built from the same prefix. Fix: set LARES_MODEL_ALIAS to <prefix>-brain.`,
    );
  const prefix = opts.alias.slice(0, -"-brain".length);
  const profile = gatewayAdmissionProfile(opts);
  const purposeModels = profile.purposeModels as Record<string, string> | undefined;
  const routes = (profile as { routes?: Record<string, { provider: GatewayVendor; model: string; providerBaseUrl: string }> }).routes;
  const embedding = profile.embedding;
  /** The one routing decision: which target, address and key serve an alias. Mistral is reached as an OpenAI-compatible target. */
  const target = (vendor: string, model: string) => `${vendor === "mistral" ? "openai" : vendor}/${model}`;
  const route = (alias: string) => {
    const own = routes?.[alias];
    if (own) return {
      model: target(own.provider, own.model), base: own.providerBaseUrl,
      key: own.provider === profile.provider ? "LARES_MODEL_PROVIDER_KEY" : vendorKeyEnv(own.provider),
    };
    return {
      model: purposeModels?.[alias] === undefined ? target(profile.provider, profile.model) : target(profile.provider, purposeModels[alias]!),
      base: profile.providerBaseUrl, key: "LARES_MODEL_PROVIDER_KEY",
    };
  };
  const config = {
    model_list: [
      ...SERVED_PURPOSES.map((purpose) => {
        const served = route(`${prefix}-${purpose}`);
        return {
          model_name: `${prefix}-${purpose}`,
          litellm_params: {
            model: served.model,
            api_key: `os.environ/${served.key}`,
            api_base: served.base,
            max_retries: 0,
            num_retries: 0,
          },
        };
      }),
      ...(embedding ? [{
        model_name: embedding.alias,
        litellm_params: {
          model: `openai/${embedding.model}`,
          api_key: "os.environ/LARES_EMBED_PROVIDER_KEY",
          api_base: embedding.providerBaseUrl,
          max_retries: 0,
          num_retries: 0,
        },
      }] : []),
    ],
    litellm_settings: {
      telemetry: false,
      callbacks: ["lares_gateway.gateway_hook"],
      disable_aiohttp_transport: true,
      drop_params: false,
      use_chat_completions_url_for_anthropic_messages: true,
    },
    router_settings: { num_retries: 0, fallbacks: [], context_window_fallbacks: [], content_policy_fallbacks: [] },
    // `disable_error_logs` is deliberately not set. In the pinned LiteLLM it skips more than the log rows: the cost of a reply that
    // broke off partway is then not added to `spend` either, and the admission adapter compares `spend` with every native cap.
    general_settings: {
      master_key: "os.environ/LARES_GATEWAY_MASTER_KEY",
      background_health_checks: false,
      disable_auto_add_proxy_admin_to_teams: true,
    },
  };
  return stringify(config);
}
