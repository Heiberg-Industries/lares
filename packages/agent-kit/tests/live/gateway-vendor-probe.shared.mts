/**
 * Shared steps for the per-vendor gateway probes (`anthropic.live.mts`, `openai.live.mts`, `mistral.live.mts`).
 *
 * Agents speak the Anthropic wire (`/v1/messages`) to the gateway; the gateway translates for the other vendors. Each probe
 * sends three requests to ONE served alias that a test gateway routes to that vendor, and checks that a turn never breaks:
 *   1. a tool call comes back as a `tool_use` block with JSON input;
 *   2. a long reply streams to its end with a stop reason and usage;
 *   3. a reasoning model's reply carries only block types the agents already accept (`text`, `tool_use`, `thinking`,
 *      `redacted_thinking`), so a reasoning block never ends a turn.
 *
 * NOT part of `pnpm test` and not run in CI: it needs a real gateway and a real key, and it spends a little money.
 * Settings come from the environment, never from this file:
 *   PROBE_GATEWAY_URL   the address of a LiteLLM proxy started by hand from the config the engine renders for the test
 *                       installation, WITHOUT the admission hook. The built-in gateway refuses any request that has no
 *                       one-use budget ticket (`x-lares-budget-intent`), and tickets are minted only inside the keeper, so
 *                       a stand-alone probe cannot call it. The probe checks vendor translation, not admission.
 *   PROBE_VIRTUAL_KEY   a key that proxy accepts for PROBE_ALIAS
 *   PROBE_ALIAS         the served alias that the test gateway routes to this vendor
 *   PROBE_REASONING     "1" when the alias is a reasoning model (turns the third check on)
 * Prints block types, stop reasons and token counts only; never a key and never reply text.
 */
const KNOWN_BLOCKS = new Set(["text", "tool_use", "thinking", "redacted_thinking"]);

function setting(name: string): string {
  const value = process.env[name];
  if (!value) { console.error(`${name} is required. See the top of this file.`); process.exit(2); }
  return value;
}

async function call(body: Record<string, unknown>) {
  const response = await fetch(`${setting("PROBE_GATEWAY_URL")}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": setting("PROBE_VIRTUAL_KEY"), "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: setting("PROBE_ALIAS"), ...body }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return JSON.parse(text) as { content: { type: string; input?: unknown }[]; stop_reason: string; usage: { input_tokens: number; output_tokens: number } };
}

/** Streams one request and reads the server-sent events to the end: what agent turns really use. */
async function stream(body: Record<string, unknown>) {
  const response = await fetch(`${setting("PROBE_GATEWAY_URL")}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": setting("PROBE_VIRTUAL_KEY"), "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: setting("PROBE_ALIAS"), stream: true, ...body }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const raw = await response.text();
  let stopReason: string | undefined, outputTokens = 0, stopped = false;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let event: { type?: string; delta?: { stop_reason?: string }; usage?: { output_tokens?: number } };
    try { event = JSON.parse(line.slice(5)); } catch { continue; }
    if (event.type === "message_delta") {
      stopReason = event.delta?.stop_reason ?? stopReason;
      outputTokens = event.usage?.output_tokens ?? outputTokens;
    }
    if (event.type === "message_stop") stopped = true;
  }
  return { stopReason, outputTokens, stopped };
}

function check(ok: boolean, what: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) process.exitCode = 1;
}

export async function probeVendor(vendor: string) {
  console.log(`vendor: ${vendor}, alias: ${setting("PROBE_ALIAS")}`);
  const tool = await call({
    max_tokens: 300,
    tools: [{ name: "get_time", description: "Returns the time in a city.", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }],
    tool_choice: { type: "any" },
    messages: [{ role: "user", content: "What time is it in Oslo? Use the tool." }],
  });
  const use = tool.content.find(block => block.type === "tool_use");
  check(use !== undefined && typeof use.input === "object" && use.input !== null, "a tool call returns a tool_use block with an object input");
  check(tool.content.every(block => KNOWN_BLOCKS.has(block.type)), "every block type is one the agents accept");

  const long = await call({ max_tokens: 2000, messages: [{ role: "user", content: "Write about 600 words on why small teams keep checklists." }] });
  check(long.stop_reason === "end_turn" || long.stop_reason === "max_tokens", `a long reply ends with a stop reason (${long.stop_reason})`);
  check(long.usage.output_tokens > 300, `usage counts the long reply (${long.usage.output_tokens} output tokens)`);

  const streamed = await stream({ max_tokens: 2000, messages: [{ role: "user", content: "Write about 600 words on why small teams keep checklists." }] });
  check(streamed.stopped, "a streamed long reply ends with a message_stop event");
  check(streamed.stopReason === "end_turn" || streamed.stopReason === "max_tokens", `a streamed long reply has a stop reason (${streamed.stopReason})`);
  check(streamed.outputTokens > 300, `a streamed long reply reports usage (${streamed.outputTokens} output tokens)`);

  if (process.env.PROBE_REASONING === "1") {
    const reasoned = await call({ max_tokens: 4000, thinking: { type: "enabled", budget_tokens: 1024 }, messages: [{ role: "user", content: "What is 17 times 23? Answer with the number only." }] });
    check(reasoned.content.every(block => KNOWN_BLOCKS.has(block.type)), `a reasoning reply has only accepted block types (${reasoned.content.map(b => b.type).join(",")})`);
    check(reasoned.content.some(block => block.type === "text"), "a reasoning reply still ends in a text block");
  }
  console.log("LAST RUN: not run yet. Record the date, alias and result here after a run.");
}
