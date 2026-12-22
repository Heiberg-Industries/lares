# Keeper gateway budget authority

This checks every model call on the included gateway against the spending limits, once
`sudo lares budget setup` has run. The keeper exposes a separate bounded
HTTP Unix socket and the console relays the two exact HTTPS POST paths
`/v1/gateway-budget/admit` and `/v1/gateway-budget/settle`. The console forwards
original bytes and signatures, holds no gateway signing key, claims no browser or
email actor, and never retries. Existing HTTPS termination supplies TLS.

The optional keeper configuration `gatewayBudget.serviceKeyFile` names the existing
protected service key shared with the gateway. It contains exactly 32 raw bytes,
is root-owned and regular, and cannot be writable by its group or accessible to
others. This code never generates or copies a key. Missing or unsafe custody
refuses the service. No console environment variable contains that key.

The production gateway factory binds recovery observation to the same prepared
financial journal used by its admission writer. Native activation is a separate
explicit source API for one already-bound, closed credential. It rechecks the
retained reviewed policy, current member and agent authority, exact owned native
key inventory, and the full SQL projection inside one owned transaction. The
first activation opens the installation and selected member; later preprovisioned
members preserve the existing installation endpoint, epoch, windows and caps.
The key is made active only after exact native readback, acknowledged SQL commit,
same-client projection observation and durable custody publication. SQL openness
alone never enables dispatch. On a server, `sudo lares budget setup` and
`sudo lares agent start <name>` drive this; a frozen ledger is lifted with
`sudo lares budget recover`
([financial journal](budget-financial-journal.md)).

## Wire and transaction boundary

Version 1 uses canonical JSON: recursively sorted keys, ASCII escapes, compact
separators and safe integer numbers. The keeper requires those exact bytes, which
also rejects duplicate fields, invalid UTF-8 and alternate numeric encodings.
Bodies are at most 8192 bytes. Domain-separated HMAC-SHA256 binds direction, POST,
the exact path and the hash of the exact body. Replies are signed independently.
The whole connection and relay have a three-second deadline. No redirect, retry,
alternate route, query or encoded path variant is accepted.

Admission discovers the persisted ticket's identity, then releases that database
connection. The store freshly verifies console/source authority and policy before
locking installation account, member account, binding and attempt. The gateway
cannot supply member, agent, incarnation or credential generation as authority.
Only acknowledged admission creates the process-local one-use dispatch permit.
The keeper consumes it synchronously before another await, then commits an opaque
grant commitment in a second store-owned transaction before signing allow. The
commitment covers exactly `version`, `nonce`, `requestHash`, `profileHash`,
`endpointHash`, `keyFingerprint`, `purposeAlias`, `attemptId` and `bindingId`, with
the `lares.gateway.grant.v1` domain. The random 256-bit nonce prevents identity
guessing from the stored digest. Raw echoed identity is not retained in that table.

A duplicate grant, failed or unacknowledged commit, expired response, disconnect or
lost allow never issues another permit or releases the reservation. Both
transactions use the store's owned transaction mechanism; a borrowed pool client
is not a replacement. The keeper uses a separate small pool with bounded
connection, lock and statement waits. Expiring HTTP work cannot authorize a late
allow even if the database subsequently finishes an uncertain admission.

## Managed model credential transport

After the SDK has shaped a managed-purpose request, the agent prepares one exact
request identity and receives a short-lived ticket. It burns the invocation before
opening a separate authenticated Unix socket to Keeper. That request is bound by a
domain-separated runtime-control HMAC to the POST path, exact body hash, ticket,
agent incarnation, nonce and deadline. Keeper looks up the persisted prepared ticket
and rechecks its request identity before using native custody. Only the two fixed
routes `/v1/messages`, `/v1/chat/completions` and `/v1/embeddings` are accepted; query strings,
alternate methods and redirects are refused.

The socket accepts request bodies up to 8 MiB, has bounded connections and a small
dispatch queue, and gives each dispatch a deadline. Keeper selects the endpoint and
credential from the matching native binding. The ticket may cross into the agent
because the agent already received it during preparation; the native credential
stays in Keeper and is never returned to the runtime. Non-success upstream bodies
and credential-bearing headers are discarded. Successful responses stream with
backpressure and client cancellation; the request is not retried and cannot fall
back to the legacy gateway key after managed-purpose preparation begins.

The transport accepts only a native operation with a current `active` receipt
paired to its original provisioning receipt. A bound-but-closed, activation-pending,
uncertain or revoked credential cannot dispatch. The focused source tests exercise
the local socket and controlled gateway fixture, but the compiled chief-runtime-to-
Keeper image proof and root-host activation wiring remain outstanding. This source
does not establish provider readiness, live spending or restore safety.

## Immutable fixed pricing

SQL024 adds a nullable `pricing_profile` to each immutable gateway binding. Legacy
bindings are not assigned invented prices and cannot pass this gate. A reviewed
snapshot has these fields:

```json
{
  "version": 1,
  "capabilityHash": "<SHA256 of the exact reviewed capability profile>",
  "format": "openai",
  "limits": {"inputTokens": 1000, "outputTokens": 1000},
  "usdPerMillionTokens": {
    "input": "10", "output": "90", "cacheRead": "5", "cacheWrite": "0"
  }
}
```

`format` may also be `embedding`, which is priced on input tokens only. Two optional
markers may be present, both only as `true`: `otherVendor` (the job runs a vendor other
than the main one) and `notCounted` (all rates zero; a call holds and costs nothing,
[ADR-0042](decisions/0042-owner-prices-and-uncounted-jobs.md)).

These numbers are synthetic test data, not provider prices or supported model
limits. Provisioning must bind real reviewed values to the exact capability hash.
The input bound is the total of all chargeable input categories; it must come
from a reviewed provider/capability bound, never a guessed tokenizer or request
byte count. The output bound covers all charged output, including thinking where
applicable. The fixed rates must cover the full permitted context range. Tiered
prices, extra provider fees and unreviewed cache classes are unsupported.

All rates are canonical nonnegative decimal USD per million tokens. The supported
rate range ends at 1,000,000 USD per million; each explicit token bound ends at
1,000,000,000. These implementation bounds keep all valid wire usage within the
ledger's monetary range. Maximum liability is total input bound times the highest
allowed input-category rate, plus full output bound times the output rate. Its
canonical value must equal the binding's immutable `maximum_liability`.

OpenAI input includes its cached-read subset, so ordinary input is
`inputTokens - cacheReadTokens`; cache writes must be zero. Anthropic ordinary
input excludes its separate cache-read and cache-write categories, so all three
input categories are charged separately. Prices use integer arithmetic: sum all
rate/count products, divide by one million, then round **up once** to the ledger's
10^-18 USD unit. A positive sub-unit charge is never truncated to zero.

## Terminal settlement and recovery limits

Settlement verifies the signed native counts, receipt hash and exact persisted
grant commitment. It reads the same immutable pricing snapshot after rotation,
window changes or member erasure. It does not require an active binding or erased
credential/purpose metadata. The store independently correlates immutable attempt
coordinates. The gateway cannot submit a USD amount or a nondispatch refund.
Its one other report is a provider refusal: the provider answered the call with
HTTP 401 or 403, which arrives before any output. The keeper settles that at zero,
exactly as it would a receipt of zero tokens, and logs the status. A 429, a 5xx,
a timeout, a dropped connection or any other answer is not a refusal.
Missing or malformed terminal evidence retains the reservation. Valid observed
usage is priced even above reviewed bounds; charges above the reservation reach
the existing conflict/full-liability/freeze path. Repeated identical receipts are
idempotent; conflicting receipts retain the greatest observed liability.

The witness observation interface alone does not provide a write-ahead financial
journal. A real recovery implementation must participate before financial commits
and integrate provisioning, member removal/erasure and the explicit restore path.
It must freeze independently before database replacement and refuse missing or
ambiguous external evidence on a replacement host. No restoration, epoch update or
rotation may silently open fresh caps or discard unknown use. The only window change
is the opening of a new UTC month, described in `budget-financial-journal.md`: it
starts at zero, and attempts with no final cost stay charged to the month they began in.

Focused protocol, pricing, relay/socket and real PostgreSQL tests exercise this
integration. The manual keeper/neutral-image workflow must also prove SQL024 in
the actual runtime images before merge. Passing these checks does not establish
restore acceptance.

Native custody records use the current protected snapshot format. This format
was introduced before release; there is no released older native-custody
snapshot to migrate. Opening an older unpublished development snapshot fails
closed and requires explicit reconciliation. No compatibility conversion is
attempted.
