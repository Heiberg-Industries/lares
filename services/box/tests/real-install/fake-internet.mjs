// The outside world for real-install-image.probe.py: the model provider, the sign-in provider, Slack's
// and Telegram's APIs and an uptime check, answering at their real names over TLS from a throwaway
// test authority. Nothing in
// the installation knows these are stand-ins. Provider replies copy a real provider's shape,
// including `caller` on tool calls, which a real provider sends and earlier fixtures left out.
//
//   node fake-internet.mjs serve <fixture dir>    the stand-ins, on 443
//   node fake-internet.mjs forward <host>         every connection on 443 goes on to <host>:443, so
//                                                 a container reaches the public address the way a
//                                                 real server does: out, and back in through Caddy.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";

const [mode, target] = process.argv.slice(2);
if (mode === "forward") {
  net.createServer((client) => {
    const upstream = net.connect(443, target);
    client.pipe(upstream).pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  }).listen(443, "0.0.0.0");
} else {
  serve(target);
}

function serve(fixture) {
  const settings = JSON.parse(readFileSync(`${fixture}/settings.json`, "utf8"));
  const record = (entry) => appendFileSync(`${fixture}/calls.jsonl`, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyId = randomBytes(8).toString("hex");
  const codes = new Map();
  const base64url = (value) => Buffer.from(value).toString("base64url");

  function idToken(grant) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://accounts.google.com", aud: settings.clientId, azp: settings.clientId, sub: settings.subject, email: settings.email,
      email_verified: true, nonce: grant.nonce, iat: now, exp: now + 3600 };
    const signed = `${base64url(JSON.stringify({ alg: "RS256", kid: keyId, typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
    return `${signed}.${createSign("RSA-SHA256").update(signed).sign(signingKey.privateKey).toString("base64url")}`;
  }

  function json(response, status, value) {
    const raw = Buffer.from(JSON.stringify(value));
    response.writeHead(status, { "content-type": "application/json", "content-length": raw.length });
    response.end(raw);
  }

  function signIn(request, response, url, body) {
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(response, 200, {
        issuer: "https://accounts.google.com",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        scopes_supported: ["openid", "email"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["plain", "S256"],
      });
    }
    if (url.pathname === "/oauth2/v3/certs") {
      return json(response, 200, { keys: [{ ...signingKey.publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: keyId }] });
    }
    if (url.pathname === "/o/oauth2/v2/auth") {
      const q = url.searchParams;
      if (q.get("client_id") !== settings.clientId || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256")
        return json(response, 400, { error: "invalid_request" });
      const code = randomBytes(24).toString("base64url");
      codes.set(code, { nonce: q.get("nonce"), challenge: q.get("code_challenge"), redirect: q.get("redirect_uri") });
      record({ kind: "sign-in", step: "authorize", redirect: q.get("redirect_uri") });
      const back = new URL(q.get("redirect_uri"));
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state"));
      back.searchParams.set("iss", "https://accounts.google.com");
      response.writeHead(302, { location: back.href, "content-length": 0 });
      return response.end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(body.toString("utf8"));
      const grant = codes.get(form.get("code") ?? "");
      const presented = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      const basic = Buffer.from((request.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString("utf8").split(":").map(decodeURIComponent);
      const secret = form.get("client_secret") ?? basic[1];
      if (!grant || presented !== grant.challenge || form.get("redirect_uri") !== grant.redirect || secret !== settings.clientSecret)
        return json(response, 400, { error: "invalid_grant" });
      codes.delete(form.get("code"));
      record({ kind: "sign-in", step: "token" });
      return json(response, 200, { access_token: randomBytes(24).toString("base64url"), expires_in: 3599, scope: "openid email", token_type: "Bearer", id_token: idToken(grant) });
    }
    return json(response, 404, { error: "not_found" });
  }

  // A vendor's MCP server (streamable HTTP, JSON answers) at a neutral public-looking name. It asks for the
  // bearer token it was given, and records what was asked, never the token.
  function mcp(request, response, url, body) {
    if (url.pathname !== "/mcp") return json(response, 404, { error: "not_found" });
    const presented = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    if (presented !== settings.mcpToken) { record({ kind: "mcp", method: "(refused)", ok: false }); return json(response, 401, { error: "bad token" }); }
    if (request.method !== "POST") { response.writeHead(405, { allow: "POST", "content-length": 0 }); return response.end(); }
    let message;
    try { message = JSON.parse(body.toString("utf8")); } catch { return json(response, 400, { error: "not json" }); }
    record({ kind: "mcp", method: message.method, ok: true });
    if (message.id === undefined) { response.writeHead(202, { "content-length": 0 }); return response.end(); }
    let result;
    if (message.method === "initialize") result = { protocolVersion: "2025-06-18", serverInfo: { name: "Example directory", version: "1" }, capabilities: { tools: {} } };
    else if (message.method === "tools/list") result = { tools: [{ name: "lookup-company", description: "Look up a company by name", annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] };
    else if (message.method === "tools/call") result = { content: [{ type: "text", text: settings.mcpAnswer }] };
    else return json(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
    const raw = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-session", "content-length": raw.length });
    return response.end(raw);
  }

  // The room mentions whose forced tool call has been answered once (see `decide`).
  const forcedOnce = new Set();
  // Text of a message's blocks, whichever of the two shapes the provider API allows it arrived in.
  const textOf = (message) => typeof message?.content === "string" ? message.content
    : (message?.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");

  // The system prompt's text, whichever of the two shapes it arrived in. Read only for the yes/no
  // answers recorded below; never recorded itself.
  const systemOf = (body) => typeof body.system === "string" ? body.system
    : Array.isArray(body.system) ? body.system.filter((block) => block?.type === "text").map((block) => block.text).join("\n") : "";

  function decide(body) {
    const messages = body.messages ?? [];
    const last = messages.at(-1);
    const blocks = Array.isArray(last?.content) ? last.content : [];
    const toolNames = (body.tools ?? []).map((tool) => tool.name);
    const everything = messages.map(textOf).join("\n");
    if (blocks.some((block) => block.type === "tool_result")) {
      const called = messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_use") : []).at(-1);
      // The room's forced call: say in the reply whether it came back as an error or as a result.
      if (settings.roomForceTool && called?.name === settings.roomForceTool && everything.includes(settings.roomForcePrompt))
        return { text: blocks.filter((block) => block.type === "tool_result").every((block) => block.is_error) ? settings.roomForceErrorReply : settings.roomForceResultReply };
      if (settings.outsidePrompt && everything.includes(settings.outsidePrompt) && /__lookup/.test(called?.name ?? "")) return { text: settings.outsideReply };
      return { text: called?.name === settings.approvalTool ? settings.approvalReply
        : called?.name === settings.noteTool ? settings.noteReply : settings.toolReply };
    }
    const asked = textOf(last);
    // A test brief: its prompt starts with the product's own marker block, and is followed by the
    // brief's real material, which may quote earlier proof prompts. So it is decided first.
    if (settings.briefMarker && asked.includes(settings.briefMarker)) return { text: settings.briefReply };
    // A mention in a room. The forced call names its tool whether or not it was offered, so the
    // check sees what the conversation does with a call to a tool the room does not have.
    // Once per mention: a second request for the same words that carries no tool result means the
    // call was dropped from the history, which is answered in words instead of a call loop.
    if (settings.roomForcePrompt && asked.includes(settings.roomForcePrompt)) {
      if (forcedOnce.has(asked)) return { text: settings.roomForceLostReply };
      forcedOnce.add(asked);
      return { tool: settings.roomForceTool, input: settings.roomForceInput };
    }
    if (settings.roomPrompt && asked.includes(settings.roomPrompt)) return { text: settings.roomReply };
    if (settings.roomStrangerPrompt && asked.includes(settings.roomStrangerPrompt)) return { text: settings.roomStrangerReply };
    if (settings.outsidePrompt && asked.includes(settings.outsidePrompt)) {
      // The connected vendor tool is `<connection>__<tool>`; the agent has its own lookups (a person lookup) that must not be picked instead.
      const tool = toolNames.find((name) => /__lookup/.test(name));
      return tool ? { tool, input: { query: "Example company" } } : { text: "PROOF_NO_USABLE_TOOL" };
    }
    if (asked.includes(settings.approvalPrompt)) {
      return toolNames.includes(settings.approvalTool) ? { tool: settings.approvalTool, input: settings.approvalInput } : { text: "PROOF_NO_USABLE_TOOL" };
    }
    if (asked.includes(settings.notePrompt)) {
      return toolNames.includes(settings.noteTool) ? { tool: settings.noteTool, input: settings.noteInput } : { text: "PROOF_NO_USABLE_TOOL" };
    }
    if (asked.includes(settings.toolPrompt)) {
      const tool = settings.toolPreference.find((name) => toolNames.includes(name));
      if (tool) return { tool };
      return { text: "PROOF_NO_USABLE_TOOL" };
    }
    if (asked.includes(settings.followUpPrompt)) {
      const kept = everything.includes(settings.toolPrompt) && everything.includes(settings.toolReply);
      return { text: kept ? settings.followUpReply : "PROOF_HISTORY_LOST" };
    }
    if (settings.doorPrompt && asked.includes(settings.doorPrompt)) return { text: settings.doorReply };
    return { text: "PROOF_OK" };
  }

  // As the real provider (measured by services/box/tests/live/provider-models.live.mts): any key but the one this
  // stand-in was started with gets HTTP 401 and this JSON body, on every route.
  const keyRefused = (request) => !request.headers["x-api-key"] || request.headers["x-api-key"] !== settings.providerKey;
  const refuseKey = (response) => json(response, 401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });

  // The free model list `lares doctor --test-model` asks for. It records only whether the key was accepted.
  function models(request, response) {
    const accepted = !keyRefused(request);
    record({ kind: "models", accepted });
    if (!accepted) return refuseKey(response);
    return json(response, 200, { data: [{ type: "model", id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", created_at: "2025-09-29T00:00:00Z" }],
      has_more: false, first_id: "claude-sonnet-4-5", last_id: "claude-sonnet-4-5" });
  }

  function provider(request, response, body) {
    let parsed;
    try { parsed = JSON.parse(body.toString("utf8")); } catch { return json(response, 400, { type: "error", error: { type: "invalid_request_error", message: "not json" } }); }
    if (keyRefused(request)) return refuseKey(response);
    const answer = decide(parsed);
    const toolCalls = (parsed.messages ?? []).flatMap((message) => Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_use") : []);
    const toolResults = (Array.isArray(parsed.messages?.at(-1)?.content) ? parsed.messages.at(-1).content : []).filter((block) => block.type === "tool_result");
    record({ kind: "model", model: parsed.model, toolResults: toolResults.map((block) => ({ isError: Boolean(block.is_error), content: JSON.stringify(block.content).slice(0, 300) })), stream: Boolean(parsed.stream), messages: (parsed.messages ?? []).length,
      lastText: textOf(parsed.messages?.at(-1)).slice(-200), tools: (parsed.tools ?? []).map((tool) => tool.name),
      // A door wraps the person's words in its own context, so the marker may sit outside the last 200 characters.
      doorTurn: settings.doorPrompt ? (textOf(parsed.messages?.at(-1)).match(new RegExp(`${settings.doorPrompt} \\w+`))?.[0] ?? null) : null,
      // A test brief's call: the product's marker in the last message (what `decide` answers on), and,
      // for a red run's triage, whether it sits anywhere else in the request.
      // The outside-tool question anywhere in the conversation, so a call that only carries the tool result is still tied to it.
      outsideTurn: Boolean(settings.outsidePrompt) && (parsed.messages ?? []).map(textOf).join("\n").includes(settings.outsidePrompt),
      briefTurn: Boolean(settings.briefMarker) && textOf(parsed.messages?.at(-1)).includes(settings.briefMarker),
      briefMarkerAnywhere: Boolean(settings.briefMarker) && JSON.stringify([parsed.system ?? null, parsed.messages ?? []]).includes(JSON.stringify(settings.briefMarker).slice(1, -1)),
      // The room markers anywhere in the conversation, so a call that only carries a tool result is still tied to its mention.
      roomMarks: [...new Set((parsed.messages ?? []).map(textOf).join("\n").match(/PROOF_ROOM_[A-Z_]+/g) ?? [])],
      // Yes/no answers about the system prompt, never the prompt: the room's own text, the
      // heading of the standing-facts block, and the seeded fact's own text.
      system: { roomInstructions: Boolean(settings.roomInstructions) && systemOf(parsed).includes(settings.roomInstructions),
                standingFacts: Boolean(settings.standingFactsHeading) && systemOf(parsed).includes(settings.standingFactsHeading),
                factText: Boolean(settings.standingFactText) && systemOf(parsed).includes(settings.standingFactText) },
      returnedCallers: toolCalls.map((block) => block.caller ?? null), answer });
    const id = `msg_01${randomBytes(11).toString("hex")}`;
    const usage = { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 18, service_tier: "standard" };
    const headers = { "request-id": `req_01${randomBytes(11).toString("hex")}`, "anthropic-organization-id": "00000000-0000-4000-8000-000000000000" };
    const toolBlock = answer.tool ? { type: "tool_use", id: `toolu_01${randomBytes(11).toString("hex")}`, name: answer.tool, input: answer.input ?? {}, caller: { type: "direct" } } : null;
    const stopReason = toolBlock ? "tool_use" : "end_turn";
    if (!parsed.stream) {
      const raw = Buffer.from(JSON.stringify({ id, type: "message", role: "assistant", model: parsed.model, content: toolBlock ? [toolBlock] : [{ type: "text", text: answer.text, citations: null }],
        stop_reason: stopReason, stop_sequence: null, usage }));
      response.writeHead(200, { ...headers, "content-type": "application/json", "content-length": raw.length });
      return response.end(raw);
    }
    const events = [["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }]];
    if (toolBlock) {
      events.push(["content_block_start", { type: "content_block_start", index: 0, content_block: toolBlock }], ["ping", { type: "ping" }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } }]);
    } else {
      events.push(["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } }], ["ping", { type: "ping" }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer.text } }]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens, input_tokens: usage.input_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }],
      ["message_stop", { type: "message_stop" }]);
    response.writeHead(200, { ...headers, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "close" });
    for (const [kind, data] of events) response.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
    response.end();
  }

  // A platform request body: JSON, or a form whose fields may themselves hold JSON (Slack sends blocks that way).
  function parseBody(request, body) {
    const raw = body.toString("utf8");
    if (!raw) return {};
    if ((request.headers["content-type"] ?? "").includes("application/x-www-form-urlencoded")) {
      const fields = Object.fromEntries(new URLSearchParams(raw));
      for (const [key, value] of Object.entries(fields)) {
        if (/^[[{]/.test(value)) { try { fields[key] = JSON.parse(value); } catch {} }
      }
      return fields;
    }
    try { const parsed = JSON.parse(raw); return parsed && typeof parsed === "object" ? parsed : {}; } catch { return {}; }
  }

  // Every `text` or `markdown_text` string in a value, in order: blocks, attachments and stream chunks flattened.
  const textsIn = (value) => typeof value !== "object" || value === null ? []
    : Array.isArray(value) ? value.flatMap(textsIn)
    : Object.entries(value).flatMap(([key, inner]) => typeof inner === "string" ? (["text", "markdown_text"].includes(key) ? [inner] : []) : textsIn(inner));
  const firstText = (body) => (typeof body.text === "string" ? body.text : typeof body.markdown_text === "string" ? body.markdown_text : textsIn(body).join(" ")).slice(0, 300);

  // What Slack answers in a room channel (any id that does not start with `D`) for the app the
  // console makes once mentions are on: bot scopes `chat:write`, `im:history`, `im:write` and
  // `app_mentions:read`, no `channels:read`, `groups:read`, `channels:history` or `groups:history`.
  // SEEN ON REAL SLACK on 16 November 2026, with an app holding exactly those four permissions, in a
  // public channel: packages/agent-kit/tests/live/slack-room.live.mts, whose LAST RUN line holds the
  // run's SUMMARY. Each answer names that probe's step. Nothing here has been seen in a private
  // channel. Slack's `provided` field was not seen (the probe does not print it) and nothing reads
  // it, so the refusals leave it out.
  const ROOM_SEEN = {
    // Seen: refused for the missing permission. Live probe step `conversations.info`.
    "conversations.info": { ok: false, error: "missing_scope", needed: "channels:read,groups:read,mpim:read,im:read" },
    // Seen: refused for the missing permission. Live probe step `conversations.replies`.
    "conversations.replies": { ok: false, error: "missing_scope", needed: "channels:history" },
    // Seen: accepted without `assistant:write`, set and then cleared, on the thread of the bot's own
    // message. Not seen: the status line on the thread of a person's mention, where the framework
    // sets it. Live probe steps `assistant.threads.setStatus (set)` and `(clear)`.
    "assistant.threads.setStatus": { ok: true },
  };
  // Seen in the earlier run that day, with `channels:read`, `channels:history` and `assistant:write`
  // among the app's permissions: `conversations.info`, `conversations.replies` and the status line
  // all answered `ok`.
  // Seen for a room too, and answered by the general `chat.*` answer below: a post, a threaded
  // reply, an update and a delete by a bot that is a member of the channel succeed with `chat:write`.
  // Live probe steps `chat.postMessage (message)`, `chat.postMessage (threaded reply)`,
  // `chat.update (threaded reply)` and `chat.delete`. The stand-in answers every other `chat.*`
  // method the same way; the live probe does not ask Slack about those.

  let slackSequence = 0;
  // Slack's Web API at https://slack.com/api/<method>. Recorded: the method, the conversation, the
  // thread, the status line and the text; never the authorization header, a token field or a raw body.
  function slack(request, response, url, body) {
    const method = url.pathname.replace(/^\/api\//, "");
    const fields = parseBody(request, body);
    const channel = typeof fields.channel === "string" ? fields.channel : typeof fields.channel_id === "string" ? fields.channel_id : null;
    record({ kind: "slack", method, channel, threadTs: typeof fields.thread_ts === "string" ? fields.thread_ts : null,
      ...(typeof fields.status === "string" ? { status: fields.status.slice(0, 100) } : {}), text: firstText(fields) });
    const ts = `${Math.floor(Date.now() / 1000)}.${String(++slackSequence).padStart(6, "0")}`;
    const room = typeof channel === "string" && !channel.startsWith("D");
    if (room && Object.hasOwn(ROOM_SEEN, method)) return json(response, 200, ROOM_SEEN[method]);
    if (method === "auth.test")
      return json(response, 200, { ok: true, url: "https://proof.invalid/", team: "Proof Workspace", user: "proof_door_bot", team_id: "T0PROOF", user_id: "U0PROOFBOT", bot_id: "B0PROOF" });
    if (method === "conversations.open") return json(response, 200, { ok: true, channel: { id: "D0PROOF" } });
    if (method === "conversations.info") return json(response, 200, { ok: true, channel: { id: channel ?? "D0PROOF", is_im: true, is_private: true, user: "U0PROOFOWNER" } });
    if (method === "conversations.replies" || method === "conversations.history")
      return json(response, 200, { ok: true, messages: [], has_more: false, response_metadata: { next_cursor: "" } });
    if (method === "users.info") {
      const user = typeof fields.user === "string" ? fields.user : "U0PROOFOWNER";
      return json(response, 200, { ok: true, user: { id: user, team_id: "T0PROOF", name: "proof-owner", real_name: "Proof Owner", deleted: false, is_bot: false,
        profile: { display_name: "Proof Owner", real_name: "Proof Owner" } } });
    }
    if (method.startsWith("chat."))
      return json(response, 200, { ok: true, channel, ts, message: { type: "message", ts, text: typeof fields.text === "string" ? fields.text : "", user: "U0PROOFBOT", bot_id: "B0PROOF" } });
    return json(response, 200, { ok: true });
  }

  let telegramSequence = 0;
  // The Telegram Bot API at https://api.telegram.org/bot<token>/<method>. The path holds the bot token,
  // so it is never recorded. The webhook's secret goes to its own file, never to calls.jsonl.
  const webhookFile = `${fixture}/telegram-webhook.json`;
  function telegram(request, response, url, body) {
    const method = url.pathname.split("/").at(-1);
    const fields = parseBody(request, body);
    const chat = fields.chat_id === undefined || fields.chat_id === null ? null : String(fields.chat_id);
    if (method === "setWebhook") {
      record({ kind: "telegram", method, chat, text: "", url: typeof fields.url === "string" ? fields.url : null });
      writeFileSync(webhookFile, JSON.stringify({ url: fields.url ?? null, secretToken: fields.secret_token ?? null }), { mode: 0o600 });
      return json(response, 200, { ok: true, result: true });
    }
    record({ kind: "telegram", method, chat, text: typeof fields.text === "string" ? fields.text.slice(0, 300) : firstText(fields) });
    if (method === "getMe")
      return json(response, 200, { ok: true, result: { id: 7000000099, is_bot: true, first_name: "Proof door bot", username: "proof_door_bot",
        can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false } });
    if (method === "getWebhookInfo") {
      const set = existsSync(webhookFile) ? JSON.parse(readFileSync(webhookFile, "utf8")) : {};
      return json(response, 200, { ok: true, result: { url: typeof set.url === "string" ? set.url : "", has_custom_certificate: false, pending_update_count: 0 } });
    }
    // As the real API: a chat action answers true, not a message.
    if (method === "sendChatAction") return json(response, 200, { ok: true, result: true });
    if (/^(send|edit)/.test(method)) {
      const chatId = /^-?\d+$/.test(chat ?? "") ? Number(chat) : chat;
      return json(response, 200, { ok: true, result: { message_id: Number(fields.message_id) || ++telegramSequence + 100, date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private", first_name: "Proof" }, from: { id: 7000000099, is_bot: true, first_name: "Proof door bot", username: "proof_door_bot" },
        text: typeof fields.text === "string" ? fields.text : "" } });
    }
    return json(response, 200, { ok: true, result: true });
  }

  const tls = { key: readFileSync(`${fixture}/server-key.pem`), cert: readFileSync(`${fixture}/server.pem`) };
  https.createServer(tls, (request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const host = (request.headers.host ?? "").split(":")[0];
      const url = new URL(request.url, `https://${host}`);
      const body = Buffer.concat(chunks);
      if (host === "api.anthropic.com" && url.pathname === "/v1/messages" && request.method === "POST") return provider(request, response, body);
      if (host === "api.anthropic.com" && url.pathname === "/v1/models" && request.method === "GET") return models(request, response);
      if (settings.mcpHost && host === settings.mcpHost) return mcp(request, response, url, body);
      if (host === settings.uptimeHost) { record({ kind: "uptime", path: url.pathname }); return json(response, 200, { ok: true }); }
      if (["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com"].includes(host)) return signIn(request, response, url, body);
      if (host === "slack.com" && url.pathname.startsWith("/api/") && request.method === "POST") return slack(request, response, url, body);
      if (host === "api.telegram.org" && /^\/bot[^/]+\/[A-Za-z]+$/.test(url.pathname) && request.method === "POST") return telegram(request, response, url, body);
      record({ kind: "unexpected", host, path: url.pathname, method: request.method });
      return json(response, 404, { type: "error", error: { type: "not_found_error", message: "not found" } });
    });
  // `port` is for tests/real-install-stand-in.test.ts only; the image check leaves it out.
  }).listen(settings.port ?? 443, "0.0.0.0");
}
