# ADR 0043 — The host helper

**Date:** 2026-12-11
**Status:** Accepted. Point 7 (opt in) was replaced on 2026-12-22: the helper is on by default (last amendment)
**Relates to:** ADR-0033 (connector settings), ADR-0034 (models per job), ADR-0040 (replacing spending keys)

## Context

The console must be able to swap the main AI key and change a job's model. Both need a root process on the server: the key file is root-owned and read by the model gateway only when it starts, and a model change rewrites the gateway's files and recreates the gateway and the keeper. Until now the only channel ran the other way: `lares` on the host talks to the keeper's root-only socket. Nothing let the keeper ask the host to do something.

## Decision

1. **A systemd socket-activated root helper** (`lares-host-helper.socket` and `.service`, program `ops/host-helper.py`). Its socket sits in `/run/lares-host-helper`, a root-owned folder (0700, socket 0600) that is mounted into the keeper container and no other. It takes one connection at a time and leaves when idle; the socket starts it again.
2. **Exactly five requests**: `provider-key.swap` (the new key), `models.set` (job and `provider/model` pairs, with typed prices or Not counted per job; see the amendment below), `vendor-key.set` (an OpenAI or Mistral key), `vendor-key.remove` (which of the two) and the read-only `vendor-models.list` (see the amendment below). Every other request, extra field, unknown job or malformed id is refused, and only a fixed phrase is logged, never the request's content.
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

## Amendment: typed prices and Not counted on `models.set`

The console must let the owner pick any model for a job, type its prices when Lares has none, or choose Not counted, as `lares models set` already can (ADR-0042). No request is added: `models.set` is widened.

- **The request.** `{"models": {job: "provider/model"}, "prices": {job: {"input", "output", "cacheRead", "cacheWrite"}}, "notCounted": [job]}`. `prices` and `notCounted` are optional. Prices are US dollars per million tokens, written as plain numbers (up to six digits, and up to six after the point), the same four as `--<job>-prices`.
- **The terminal command's rules.** Prices or Not counted only for a job moved in the same request; never both for one job; only for writer, utility or gate, never for the main model or the embedding name; not for a job moving onto the main model or staying on its own model. A request outside them is refused with a plain reason before anything is touched, and nothing changes. The helper then runs `models_set` with `--<job>-prices` and `--<job>-not-counted`; a Not counted job carries `--confirm-not-counted`, because the owner chose it in the request itself, after the warning ADR-0042 requires wherever the choice is offered. That warning is the console's to show.
- **Put back as before.** The budget state (typed prices in `aliasPrices`, the `notCounted` list) is one of the files a model change snapshots, so a change that fails before the first spending key moves gets the old models, prices and Not counted state back.
- **A record of each change.** The helper keeps, beside its outcome, what the request moved: each job, the model it ran before and the one asked for, and whether its prices were typed (with the prices), taken from the table, kept, the main model's, or Not counted. It writes the same to its log. A model change carries no key, so the record holds none.
- **Keeper side.** `models.change` is owner only. Its trail row (who and when, the jobs, models, typed prices and Not counted; never the session token) has the same id as the helper request, and the call returns as soon as the helper has taken it, because the change recreates the keeper. The keeper watches the change and writes how it ended as `models.change.result`, naming the accepted row and carrying the helper's record; a keeper started after the change does the same for changes it finds unfinished, and `models.change.status` asks again on the owner's behalf. A refusal from the helper reaches the owner in the helper's words. When the helper cannot be reached and the request was never sent (the connection never opened), the call is refused and nothing started. When the request may have reached the helper but no answer came back, the call is not recorded as refused: the owner is told the outcome is not known yet, nothing is sent again, and the change is watched and settled like any other, because the helper may be running it.

## Amendment: one read-only request (the vendors' chat models)

The console's model picker shows each vendor's chat models, but only for a vendor with a saved key. The keys are held by this helper and read by the gateway; the keeper and the console cannot see them. The owner decided that the helper answers the question itself: keys never leave the helper, and the keeper gets no read access to the key files. The list grows from four to five.

- **The request.** `{"id", "action": "vendor-models.list", "input": {}}`. Anything in `input` is refused. It names no vendor, path or address: the vendors are the same two fixed words as `vendor-key.set`, and each is asked at its fixed model-list address, the same call the key check makes.
- **What the answer may contain.** One entry per vendor (OpenAI, Mistral): its fixed id and name; `main: true` when the vendor runs the main model; and `key: "none"`, or `key: "saved"` with either `models` (each a model id and, where the vendor gives one, a display name) or `unavailable` with a short fixed reason ("the vendor refused the saved key (HTTP 401)", "the vendor did not answer in time" and the like). Only chat models are listed: Mistral marks them itself (`completion_chat`), though it marks its Voxtral audio models too, so those are left out by name; OpenAI's list does not, so its chat families are named and embedding, audio, image, moderation and older completion models are left out. No key, no part of a key and no fingerprint of one is ever in the answer or the log. Nothing the vendor or the network says is repeated in a reason, so a key cannot come back in an error.
- **Which key.** A vendor's own key file (`<vendor>-provider-key`), or the main key when that vendor runs the main model, as the gateway does. A vendor with no key is not called at all. The key goes only to its own vendor.
- **It changes nothing on the server.** No file is written, no service restarted, no lock taken and nothing kept in `result.json` or the history. It is answered at once, also while a change is running. The vendors are asked side by side, each with its own deadline (ten seconds), so one that fails or hangs is reported as "list unavailable" and the other still answers.
- **The log** holds one line per answer: each vendor's state and how many chat models, never a key.
- **Keeper side.** `models.vendors` is owner only, with the same refusal as `models.change`. It asks the helper and passes the answer to the console unchanged; an answer that is not exactly the shape above is refused whole, so nothing else the helper might say reaches the console. Its trail row records the call, not the lists.

## Amendment: Anthropic in the model list, and jobs on another vendor

An installation with only an Anthropic key had nothing to choose from, and `models.set` refused every model that was not from the main key's vendor. Both change; no request is added.

- **`vendor-models.list` covers Anthropic, OpenAI and Mistral**, under the same rules: each key goes only to its own vendor, no key is in an answer or a log, and one vendor that fails does not stop the others. Everything Anthropic lists is a chat model, so nothing is filtered by family. Its list comes in pages. All pages are read within the one deadline and size limit a vendor has; if any page fails, the whole list is unavailable, because a short list would look complete.
- **`vendor-key.set` and `vendor-key.remove` stay OpenAI and Mistral only.** The main key is replaced with `provider-key.swap` and never removed (ADR-0034, decision 8).
- **`models.set`, like `lares models set`, takes a model from any of the three vendors that has a key**: the main key for the main model's vendor, otherwise the vendor's own key file. A vendor with no key is refused by name before anything is written. Prices, Not counted, putting back and finishing forward are unchanged.
- **An agent with its own provider key** holds one for the main model's vendor only. Moving a job it uses to another vendor is refused, naming the agent (ADR-0034, decision 7). The command asks the keeper, over the host-only socket, which agents have a key of their own and which model names each uses (`budget.agents-with-own-key`: names only, never a key). When the keeper cannot say, the job is not moved. A change that stopped half-way is not asked again: it passed before its first write and is finished forward.

## Consequences

- The boundary the keeper can cross is a fixed list of requests (four changes and one read-only question), readable in one file.
- A reply in progress should finish before a change (up to two minutes). The helper asks the keeper for a count of replies in progress; a keeper that does not report one counts as quiet, so until the keeper gives that signal a change does not wait.

## Amendment: the console form for vendor keys

The OpenAI and Mistral keys are rows on the console's shared connector form: a key, no address, the gateway as consumer. Saving and removing go through `vendor-key.set` and `vendor-key.remove` as above; the helper's request list does not change.

- **The Check is the keeper's own.** The helper checks a key only as part of saving it, so the Check button before saving is one `GET /v1/models` the keeper makes itself, with the key as a bearer token, through the egress proxy. The key is held in the keeper's memory for that call and never logged or kept; the list that comes back is never kept.
- **The keeper may reach exactly `api.openai.com` and `api.mistral.ai`, port 443**, added to the keeper's own check hosts beside the Notion one. Not a wider suffix, and no agent gains a host.
- **Status** is the keeper's own record of which vendors hold a key, set when the helper reports a save or removal done (the keeper cannot read the host's key files, and the helper's request list does not change). A key put there by hand, outside the console, shows as not connected until it is saved once from the console. The Check needs a typed key, so it is unavailable while the saved key is kept. A save or removal is accepted at once and applied in the background, since the gateway restart outlasts the console's wait; the row reads "Restarting" until the helper says how it ended, and shows the helper's own sentence when it refused (a job still uses that vendor) or put the old key back.

## Amendment, 2026-12-22: on by default

This replaces point 7, "Opt in".

- **What changes.** The installer turns the helper on, for a new install and for every `lares update`, before it writes the keeper's settings, so the keeper comes up once with the folder mounted. `lares host-helper enable` stays, for a server where that failed, and runs the same code (`ops/host-helper-on.sh`).
- **Why.** The console's model and key pages do nothing without the helper. Opt in meant that every owner met an error there first, then had to run a command on the server and get the keeper recreated.
- **What still limits it.** Nothing about what the helper accepts or who can reach it changes. It answers the fixed list of requests above and refuses everything else. Its socket is root-only (0600) in a root-only folder (0700), and that folder is mounted, read-only, into the keeper container and into nothing else.
- **When it cannot be turned on** (a server without systemd, for example), the install or update still finishes. It says what will not work and which command to run later, and the keeper keeps the inert mount. `lares doctor` says whether the helper is on.
- **A keeper that is running** is recreated only when the helper's folder is not mounted in it as it should be, and only after its log is saved. That is read from the running container, not from the settings file, so an earlier `enable` or a run that was cut off is caught too.
- **After a restart of the server.** The folder is under `/run`, which starts empty. The socket unit makes it again: systemd starts sockets before ordinary services, docker included, so no extra ordering is needed. If that unit fails or was removed, docker makes an empty folder and the keeper starts without the helper; before this change, docker refused to start the keeper.
- **After a rollback** to a release from before the helper, the units stay behind and do nothing: that release's keeper never connects to the socket.
