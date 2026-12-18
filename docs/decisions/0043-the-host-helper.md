# ADR 0043 — The host helper

**Date:** 2026-12-11
**Status:** Accepted
**Relates to:** ADR-0033 (connector settings), ADR-0034 (models per job), ADR-0040 (replacing spending keys)

## Context

The console must be able to swap the main AI key and change a job's model. Both need a root process on the server: the key file is root-owned and read by the model gateway only when it starts, and a model change rewrites the gateway's files and recreates the gateway and the keeper. Until now the only channel ran the other way: `lares` on the host talks to the keeper's root-only socket. Nothing let the keeper ask the host to do something.

## Decision

1. **A systemd socket-activated root helper** (`lares-host-helper.socket` and `.service`, program `ops/host-helper.py`). Its socket sits in `/run/lares-host-helper`, a root-owned folder (0700, socket 0600) that is mounted into the keeper container and no other. It takes one connection at a time and leaves when idle; the socket starts it again.
2. **Exactly four requests**: `provider-key.swap` (the new key), `models.set` (job and `provider/model` pairs), `vendor-key.set` (an OpenAI or Mistral key) and `vendor-key.remove` (which of the two). Every other request, extra field, unknown job or malformed id is refused, and only a fixed phrase is logged, never the request's content.
3. **The same code as the terminal.** The helper imports `budget-commands.py` and uses its key writing, gateway restart, price table and `models_set`, under the same lock. `lares provider-key set` and `lares models set` are unchanged and keep working.
4. **Check, write, restart, wait, put back.** A key is checked first with the provider's model-list call, written beside a kept copy of the old one, the gateway is restarted and watched, and on any failure the old key is written back and the gateway restarted again. A model change snapshots the files it touches and puts them back, and recreates the gateway and keeper, if it fails before the first spending key moves; after that, going back would leave keys that match no policy, so the change is reported as unfinished and the terminal command carries on from where it stopped (as ADR-0034 says).
5. **Short answer, then work.** A model change recreates the keeper, so the keeper cannot wait for the answer. The helper answers `running` at once and keeps the outcome in `result.json` beside the socket. The keeper asks again with the same request id; a repeated id reports and never repeats the change. A different id while one change runs is refused as busy.
6. **A key is never logged**, never put in an answer or in `result.json`, and never in an error message; unexpected errors are reported by type only.
7. **Opt in.** `lares host-helper enable` installs the two units and tells the keeper's compose file where the folder is. Without it the mount is inert (`/dev/null`).

## Not changed

The terminal commands, their prompts and the spending-key move.

## Amendment: two more requests (vendor keys)

The list grows from two to four: `vendor-key.set` and `vendor-key.remove`, for the OpenAI and Mistral keys the gateway reads beside the main key (ADR-0034). The console form for them is separate work; this is the server side.

- **Same shape as the key swap.** The vendor's own model-list call checks the new key first; the previous key file is kept; the key is written, the gateway restarted and watched; on any failure the previous file is put back (or the new one removed, if there was none) and the gateway restarted again. A key is sent only to its own vendor, never logged, never in an answer.
- **A key that a job uses is not removed.** The helper reads which vendor each job runs on from `installation.env`, the setting the gateway's config is built from, never from the request, and refuses with the job's name ("Move Gate off Mistral first"). The main model's provider is not touched by either request: its key is the main key, changed with `provider-key.swap`.
- **Why the wider list is safe.** The vendor is one of two fixed words and selects a fixed file name (`<vendor>-provider-key` in the secrets folder), so the request cannot name a path. Nothing is added that the keeper could not already ask in kind: a key file the gateway reads and a gateway restart. No request carries a command, a path or an address, and every other request, extra field or unknown vendor is still refused with a fixed phrase.
- **Keeper side.** The keeper declares these as connectors with no address, whose consumer is the gateway and whose change goes through the helper, not through the keeper's own file write (they are kept apart from the connectors that have an address).

## Consequences

- The boundary the keeper can cross is two fixed requests, readable in one file.
- A reply in progress should finish before a change (up to two minutes). The helper asks the keeper for a count of replies in progress; a keeper that does not report one counts as quiet, so until the keeper gives that signal a change does not wait.

## Amendment: the console form for vendor keys

The OpenAI and Mistral keys are rows on the console's shared connector form: a key, no address, the gateway as consumer. Saving and removing go through `vendor-key.set` and `vendor-key.remove` as above; the helper's request list does not change.

- **The Check is the keeper's own.** The helper checks a key only as part of saving it, so the Check button before saving is one `GET /v1/models` the keeper makes itself, with the key as a bearer token, through the egress proxy. The key is held in the keeper's memory for that call and never logged or kept; the list that comes back is never kept.
- **The keeper may reach exactly `api.openai.com` and `api.mistral.ai`, port 443**, added to the keeper's own check hosts beside the Notion one. Not a wider suffix, and no agent gains a host.
- **Status** is the keeper's own record of which vendors hold a key, set when the helper reports a save or removal done (the keeper cannot read the host's key files, and the helper's request list does not change). A key put there by hand, outside the console, shows as not connected until it is saved once from the console. The Check needs a typed key, so it is unavailable while the saved key is kept. A save or removal is accepted at once and applied in the background, since the gateway restart outlasts the console's wait; the row reads "Restarting" until the helper says how it ended, and shows the helper's own sentence when it refused (a job still uses that vendor) or put the old key back.
