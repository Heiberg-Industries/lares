# ADR 0043 — The host helper

**Date:** 2026-12-11
**Status:** Accepted
**Relates to:** ADR-0033 (connector settings), ADR-0034 (models per job), ADR-0040 (replacing spending keys)

## Context

The console must be able to swap the main AI key and change a job's model. Both need a root process on the server: the key file is root-owned and read by the model gateway only when it starts, and a model change rewrites the gateway's files and recreates the gateway and the keeper. Until now the only channel ran the other way: `lares` on the host talks to the keeper's root-only socket. Nothing let the keeper ask the host to do something.

## Decision

1. **A systemd socket-activated root helper** (`lares-host-helper.socket` and `.service`, program `ops/host-helper.py`). Its socket sits in `/run/lares-host-helper`, a root-owned folder (0700, socket 0600) that is mounted into the keeper container and no other. It takes one connection at a time and leaves when idle; the socket starts it again.
2. **Exactly two requests**: `provider-key.swap` (the new key) and `models.set` (job and `provider/model` pairs). Every other request, extra field, unknown job or malformed id is refused, and only a fixed phrase is logged, never the request's content.
3. **The same code as the terminal.** The helper imports `budget-commands.py` and uses its key writing, gateway restart, price table and `models_set`, under the same lock. `lares provider-key set` and `lares models set` are unchanged and keep working.
4. **Check, write, restart, wait, put back.** A key is checked first with the provider's model-list call, written beside a kept copy of the old one, the gateway is restarted and watched, and on any failure the old key is written back and the gateway restarted again. A model change snapshots the files it touches and puts them back, and recreates the gateway and keeper, if it fails before the first spending key moves; after that, going back would leave keys that match no policy, so the change is reported as unfinished and the terminal command carries on from where it stopped (as ADR-0034 says).
5. **Short answer, then work.** A model change recreates the keeper, so the keeper cannot wait for the answer. The helper answers `running` at once and keeps the outcome in `result.json` beside the socket. The keeper asks again with the same request id; a repeated id reports and never repeats the change. A different id while one change runs is refused as busy.
6. **A key is never logged**, never put in an answer or in `result.json`, and never in an error message; unexpected errors are reported by type only.
7. **Opt in.** `lares host-helper enable` installs the two units and tells the keeper's compose file where the folder is. Without it the mount is inert (`/dev/null`).

## Not changed

Vendor keys beyond the main one are refused until vendors exist (ADR-0034). The terminal commands, their prompts and the spending-key move.

## Consequences

- The boundary the keeper can cross is two fixed requests, readable in one file.
- A reply in progress should finish before a change (up to two minutes). The helper asks the keeper for a count of replies in progress; a keeper that does not report one counts as quiet, so until the keeper gives that signal a change does not wait.
