# Gateway admission adapter contract

This is the engine's adapter for the digest-pinned LiteLLM 1.101.6 image. On the
included gateway, `sudo lares budget setup` switches spending checks on
([install guide](install.md), section 6): it creates the ledgers, the reviewed
prices and the signing key. An absent authority refuses model calls. The isolated
CI fixture is never a production configuration option.

A job may run on Anthropic, OpenAI or Mistral. Agents keep calling the same route
and the gateway translates; only the usage format follows the vendor.

The included gateway uses the original upstream image, with engine Python files
mounted read-only. The native CLI prepares its database before the outer ASGI
application forwards the native application lifecycle and authentication. Existing
external gateways remain operator-controlled: the engine does not administer,
wrap, replace or fall back from them automatically.

The rc.13 installation and member-budget path uses the included gateway only; the
installer does not offer an external-gateway choice. A repair retains an older
configured endpoint, but that does not make it part of rc.13's Keeper-enforced
member-budget path. No external gateway is changed or automatically adopted.

## Version 1 signing and admission

The service uses a separate protected file containing exactly 32 raw key bytes.
Every RPC uses HTTPS with ordinary certificate verification, no redirects and no
retry. `SSL_CERT_FILE`, if configured, supplies a trusted CA file. There is no TLS
verification bypass. The method is `POST`; the fixed paths are
`/v1/gateway-budget/admit` and `/v1/gateway-budget/settle`.

`canonical(x)` means UTF-8 JSON with recursively sorted object keys, no insignificant
spaces, ASCII escapes and no nonfinite numbers. The protocol contains ASCII strings
and integers no larger than JavaScript's exact integer range. The header
`x-lares-signature` is lowercase hexadecimal HMAC-SHA256 of:

```text
canonical(["lares.gateway.rpc.v1", direction, "POST", rpcPath, sha256(exactRpcBodyBytes)])
```

`direction` is `request` or `response`. Responses must be HTTP 200 and have a valid
signature, verified in constant time. Whole RPC duration is at most 3 seconds;
request and response bodies are at most 8192 bytes. An unacknowledged response is
not retried and never restores a spending right.

The admission body has exactly these fields:

```text
version: 1
nonce: fresh 64-character lowercase hexadecimal request nonce
ticket: prepared intent ticket, 43 base64url characters
requestHash: hash of the exact captured model request
profileHash: sha256(canonical(reviewedProfile))
endpointHash: selected gateway endpoint identity
keyFingerprint: sha256(native virtual key UTF-8 bytes)
purposeAlias: requested purpose alias
```

The model request hash is hexadecimal SHA256 of:

```text
UTF8("lares.gateway.raw-request.v1") || NUL || ASCII(method) || NUL || ASCII(path) || NUL || rawBodyBytes
```

The caller must hash the final bytes after prompt-cache shaping and send those
same bytes. Model routes accept no query or encoded-path variants. The intent
ticket travels in `x-lares-budget-intent`; it is removed before native LiteLLM
receives headers, so native request snapshots cannot retain it.

An allow response contains exactly `version`, `state: "allowed"`, `nonce`,
`requestHash`, `profileHash`, `endpointHash`, `keyFingerprint`, `purposeAlias`,
`attemptId`, `bindingId`, `providerKey` and integer `validForMs` between 1 and 3000, plus
`notCounted: true` only for a job the owner chose not to count
([ADR-0042](decisions/0042-owner-prices-and-uncounted-jobs.md)). All echoed
fields must match. IDs are UUIDs. Local validity ends at the earlier of the
request's five-second monotonic deadline and RPC-start plus `validForMs`; server
wall clocks are not used to extend it. The authority reports its whole RPC window in
`validForMs`, not what is left of it: the gateway already counts from RPC-start, so
time spent inside the RPC must not be subtracted twice.

A refusal because a monthly spending limit is reached is the one refusal that is
explained. The authority answers HTTP 200, signed like an allow, with exactly `version`,
`state: "denied"`, `reason`, `message` and the same seven echoed fields as an allow
(`nonce`, `requestHash`, `profileHash`, `endpointHash`, `keyFingerprint`,
`purposeAlias`). `reason` is `member-limit` or `installation-limit`, and `message` is
the finished sentence, written in one place (`limitSentence` in
`gateway-admission-protocol.ts`, using the UTC calendar date of the active window's
end, English only):

```text
member-limit:        You've reached your monthly limit of $15. It resets on 1 December 2026.
installation-limit:  This installation has reached its monthly spending limit. It resets on 1 December 2026.
```

The amount is the member's own cap (`$15`, or `$12.50` when it has a fractional part).
The installation sentence carries no amount, anywhere on the wire or in any layer. If
the member and the installation are both over, the member sentence is sent. The reason
is computed inside the admission transaction on the financial connection; no other path
reads the budget tables for it. The gateway repeats `message` only when it matches
exactly one of those two shapes and every echoed field matches; anything else, and every
other refusal (stale policy, missing caps, endpoint mismatch, unsigned or non-200 replies),
stays the fixed text `I could not verify permission to spend. Please check the gateway
setup.` The gateway returns the sentence as the `message` of its HTTP 400
`budget_admission_refused` error, and the agent doors (Slack, Telegram, and the
scheduled jobs that send through them) print it only if it again matches one of the two
shapes.

The authority must derive member, agent, incarnation, credential generation,
current authority and recovery state from the persisted ticket and binding. None
is established by caller billing metadata. It must commit admission and consume
its local dispatch permit before signing the allow. A replay must not mint another
allow, including when the first response was lost.

### Which provider key pays

`providerKey` is `installation` or the revision id (a UUID) of the calling agent's own
model-provider key. It is chosen inside the admission transaction from the agent the
ticket belongs to, so it applies to conversation steps and to that agent's scheduled work
and tools alike, and it is part of the grant hash: a settle receipt must echo it exactly.
Embeddings always use the installation's embedding key; an embeddings grant that names
an agent key is refused. An agent with no key of its own gets `installation`. An agent's own key belongs to the main
model's vendor, so its call to a job on another vendor is refused before anything is reserved.

Only the id crosses the wire. The key is a root-only file, `<revision>`, in
`secrets/gateway-provider-keys/` under the keeper-owned root (mode 0400, directory 0700).
The keeper writes it from the host command `lares agent provider-key set <agent>
--key-file <path>`; the gateway sees that directory read-only at
`/run/lares/provider-keys` and nothing else does. After an allow, the gateway opens the
named file once for that request (no links, a regular single-link file owned by root,
no group or other bits, one line of 1 to 4096 printable characters), holds the key on the
request only and clears it when the request ends. A file added or replaced after the
gateway started is used without a restart.

A missing or unsafe file is the fixed refusal above. The gateway never falls back to the
installation key and never retries. Before the request is sent, the transport checks in
constant time that its one credential header is exactly the selected key and that no
header carries the installation key; otherwise nothing is sent. Removing a key deletes
its row at once and its file after a short grace period, so a call admitted a moment
earlier can still finish. Spending limits apply whichever key pays. Diagnostics record
only whether an agent key was selected. The keys are data: they are not part of the
installation's settings, not shown anywhere and not reported by the doctor.

The designated owner can also set or remove the key in the console, in the "Own model
key" section of the agent's Access tab. It goes through the same keeper code as the host
command (same file, same row, same grace period), and the keeper checks the signed-in
session itself: only the installation's designated owner is accepted, not another
administrator. There is no key test yet: a wrong key is saved as given, and that agent's
chats are refused until the key is replaced or removed. The console shows only whether
the agent has its own key and the date it was set, never the key.

## Fresh policy and physical dispatch

After admission completes, the gateway opens a fresh native database transaction
and locks the exact native key, user, team, membership and member-budget rows.
It verifies current identity, expiry, model permissions, membership and configured
caps. Missing rows/caps or unsupported policy relationships refuse. No native
database lock crosses the gate RPC.

The row locks establish the policy check's order relative to native revocation.
They remain held until the guarded physical send returns response headers or
fails, with a maximum transaction lifetime of 35 seconds. Physical response-header
time is independently bounded to 30 seconds, even if an SDK supplies a longer
timeout. Cleanup is bounded to 2 seconds. The one-use request right is consumed
synchronously before the physical transport's first await. Failed, expired,
cancelled and uncertain outcomes never rearm it. This does not make the two
databases one atomic budget authority; the admission ledger owns reservations.

Both model formats use target-specific injected clients. Only the reviewed
Anthropic-envelope to OpenAI-completion translation may share one request state
across two deployment-hook phases. The final HTTP guard applies to SDK retries,
native reconnections and message-reformat loops. Redirects, alternative routes,
unreviewed callbacks, response caching and Rust execution are disabled/refused.

The pinned native model-budget limiter and database cost logger remain installed.
The adapter verifies the budget/service/proxy hooks against their native owner-held
objects and records callback identities at startup. The separate native async cost
logger and four router accounting methods are admitted only in their reviewed event
lists. Native lazy promotion may add the same approved primary objects to event
lists; replacement objects and unknown callbacks refuse. Native shadow evaluation
can create detached provider requests, so its exact hook class is removed from all
nine callback registries before readiness. A subclass or later reintroduction
refuses; no shadow hook is invoked during removal. These checks do not establish
that native accounting and the admission ledger are one atomic authority.

## Terminal receipts

Complete provider usage settles in this adapter, and so does one refusal: when the
provider's own response status is HTTP 401 or 403, the transport sends a
`kind: "provider-refusal"` receipt with that `status` and no usage, and the keeper
settles it at zero. There is no affirmative-nondispatch refund path. Any other
status (429 and 5xx included), missing terminal usage, cancellation, timeouts,
dropped connections, malformed responses, failed cleanup and uncertain delivery
retain the reservation.

The injected transport observes actual uncompressed provider JSON/SSE bytes before
SDK normalization. It requests `Accept-Encoding: identity`; a compressed response
retains the reservation. Evidence is transient and bounded to 1 MiB and 120 seconds.
A declared terminal stream tail is drained for at most 2 seconds before its marker
is yielded, detecting late/conflicting bytes. No prompt or response content enters
a receipt or log.

OpenAI streams require consistent response IDs, a single completed choice at index
zero, a valid final aggregate usage and `[DONE]`. Anthropic streams require valid
initial input/cache counts, a final delta with stop reason and cumulative output,
then `message_stop`. Invalid or conflicting events poison the receipt. Native
processing must also complete normally; synthesized SDK counts are never charged.

The settlement body echoes `version`, `nonce`, `requestHash`, `profileHash`,
`endpointHash`, `keyFingerprint`, `purposeAlias`, `attemptId`, `bindingId`, followed
by `kind: "terminal-usage"`, `format`, `usage` and `receiptHash`, or by
`kind: "provider-refusal"`, `status` (401 or 403) and `receiptHash`.
`receiptHash = sha256(canonical(body without receiptHash))`.

`format` describes the actual provider wire format, regardless of caller lane:

| Format | `inputTokens` | `outputTokens` | `cacheReadTokens` | `cacheWriteTokens` |
| --- | --- | --- | --- | --- |
| `openai` | `prompt_tokens`, including cached input | `completion_tokens` | cached subset of input | zero in this reviewed format |
| `anthropic` | `input_tokens`, excluding cache read/write categories | final cumulative `output_tokens` | separate cached read input | separate cache creation input |

The authority must apply its reviewed profile prices to those semantics and
construct the ledger's fixed receipt; the gateway supplies no claimed USD amount.
Settlement is one attempt. A lost acknowledgement leaves the outcome unconfirmed
to the gateway: the authority may already have committed the settlement. The
gateway does not retry or infer a refund; separate recovery inspects the durable ledger.

## Verification

`python3 -B services/box/tests/gateway-admission.test.py` exercises the wire contract,
actual embedded fixture framing and raw request hash without Docker or providers.
The manual `keeper and neutral runtime images` CI workflow runs
`services/keeper/tests/gateway-admission-image.probe.py` in the original pinned
image against isolated HTTPS fixtures. Passing source tests alone is not evidence
that the pinned image's hooks, clients or stream handling work. Neither probe
proves production price liability, durable account provisioning or restore safety.

The manually guarded live probe is
`services/keeper/tests/live/gateway-provider-usage.live.py` (**UNRUN**). After separate
approval to spend, an operator selects one `stream` or `nonstream` mode, an existing
reviewed profile, its exact provider/model, a protected provider key file and an
explicit output limit of at most 32 tokens. `--help` is safe without credentials.
The probe requires `I_UNDERSTAND_THIS_SPENDS_MONEY=1` and makes one tiny synthetic
request directly to that profile's HTTPS provider endpoint, with standard TLS,
no redirects and no retries. It feeds the actual bytes through the same
`WireEvidence` parser and reports only format/mode/success and a digest of validated
terminal counts. A parent process kills and reaps the guarded worker after 152
seconds, including DNS, trickled HTTP framing and cleanup. Errors, compressed or ambiguous responses fail without printing
URLs, credentials, prompts or response bodies. This is the live counterpart to the
provider response fixtures; it does not prove gateway enforcement or replace the
pinned-image integration proof. It is never run automatically or as part of CI.

Mode `tool-follow-up` (Anthropic format, output limit of at most 512 tokens) makes two
requests under the same guards. The first asks for one tool call. The provider's real
reply goes through the gateway's own request check and then back to the provider with a
tool result. A synthetic provider cannot show this, because the fields of a real tool
call are the provider's to add. Run it after a provider or model change; a refusal here
means any chat turn that uses a tool would fail on its next model call.
