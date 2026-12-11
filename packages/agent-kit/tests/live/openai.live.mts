/**
 * Live probe: the built-in gateway serving openai behind the Anthropic wire. Run by hand against a test gateway whose
 * PROBE_ALIAS goes to openai. Settings and checks are described in gateway-vendor-probe.shared.mts.
 *
 *     PROBE_GATEWAY_URL=… PROBE_VIRTUAL_KEY=… PROBE_ALIAS=… npx tsx packages/agent-kit/tests/live/openai.live.mts
 *
 * LAST RUN: not run yet.
 */
import { probeVendor } from "./gateway-vendor-probe.shared.mjs";

await probeVendor("openai");
