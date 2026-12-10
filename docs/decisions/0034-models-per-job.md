# ADR 0034 — The owner chooses the model per job from the console, across Anthropic, OpenAI and Mistral

**Date:** 2026-12-01
**Status:** Accepted (design agreed with the owner, 1 December 2026); revised 3 December 2026 after the owner's ruling on review (a model change follows ADR-0040; "Not counted" taken out until it has its own design); revised 4 December 2026 (recovery after a crash during a model change); revised 10 December 2026 (only an extra vendor key can be removed; the main AI key can only be replaced, as ADR-0033 says)
**Supersedes:** —
**Amends / reconciles:** ADR-0040 §4 (a confirmed price change may replace the keys, decision 6). ADR-0033 (an extra vendor key can be removed, decision 8). ADR-0013 (agents name purposes; the gateway maps them to models). ADR-0013 stays in force: a job still names a purpose, and the gateway still does the mapping. This record follows ADR-0040 for the spending keys. It says who may change the mapping, from where, and which vendors it may point at. It builds on ADR-0033 (one console form for connector keys and addresses, and the host-side helper that applies a key change) and on ADR-0019 (integrations).

## In plain language

1. Each job Lares runs (for example the chief of staff's replies, review, or image work) uses one model. Until now the choice of model was fixed in the installation and changing it meant editing settings by hand.
2. The owner can now pick the model for each job from the console, and the same change can be made from the terminal. Both go through one path.
3. The owner can pick from three vendors: Anthropic, OpenAI and Mistral. Mistral is the option for owners who want a European provider. A vendor is available once its key is set.
4. The console lists the vendor's current chat models, fetched live from that vendor. Lares marks the model it has tested for that job as **Recommended** and shows it first. A model Lares has not tested for that job is allowed, with the line: "Not tested by Lares for this job; if replies break, switch back."
5. Some models have no published price Lares knows, for example a model billed by length or by region. For these the owner enters the price per million tokens (input and output, plus cache read and write where the vendor charges for them), with a link to the vendor's price page. The price entered must be the highest rate the vendor charges for any context length or region the job can reach, so spending limits never undercount. Spending limits keep counting against those prices.
6. Every job counts against the spending limits. A job without a known price cannot be used until the owner enters one. Leaving a job uncounted is not part of this record; it needs its own design.
7. Applying a change restarts the gateway. Where spending keys exist, they are then replaced and the agents that were running start again (ADR-0040). Agents pause for a few minutes; the console says so before the owner presses Save. If something fails before the first old key is switched off, the previous settings are put back automatically. After that the change is finished, not undone.
8. Only the owner may make these changes. Every change is logged: who, when, which job, from which model to which, and the prices entered.

## Context

Lares sends every model call through one gateway that the installation runs. Agents name a purpose (ADR-0013), and the gateway maps the purpose to a model. Until now the gateway accepted one vendor at a time, one provider address and one key per profile, so the installation had one vendor for everything. Changing it was an engineering task.

Three things pushed this to a decision:

- Owners want to try other vendors without an engineer, and some want Mistral for data-residency reasons.
- Model names and prices change often. A list fixed in the release goes stale, and a price that is unknown must not silently count as zero.
- Changing a key or a model can briefly interrupt agents. That needs a clear pause notice and a safe way back.

### Non-goals

- **The Embed job** is out. Re-embedding stays a terminal-only operation and is not offered in the console.
- **Installations that run their own outside gateway** are out. Their page is read-only and says: "Your own gateway decides the models."
- **Other vendors** are out for now. Only Anthropic, OpenAI and Mistral are in scope.
- **The installer's questions** are out. The installer does not ask about models in this change.

### Approaches considered

1. **Rewrite the gateway settings and restart the gateway (chosen).** One settings record. The console and the terminal share one path. Putting the old settings back is simple, because it is a file write plus a restart.
2. **Change live through the gateway's admin interface.** No pause for agents. Rejected: it means the gateway's master key is widened, the settings are split across two places, and putting things back is harder.
3. **Apply changes overnight.** Rejected: owners need to see a change take effect when they make it.

## Decision

1. **Three vendors, one change.** Anthropic, OpenAI and Mistral are all supported together. The gateway accepts a per-alias vendor, provider address, key and wire format. Each vendor has its own key file. Mistral is allowed as a provider.
2. **Any chat model from a vendor that has a key.** The list comes live from the vendor. The model Lares has tested for each job is marked Recommended. The recommended table is set per release, per job, and each entry is checked by a live probe before it is listed.
3. **Agents keep the Anthropic wire format** (`/v1/messages`). The gateway translates for the other vendors. Each vendor has a live probe under `tests/live/` that checks tool calls, a long reply, and that reasoning blocks never break a turn. Probes are run by hand and named in the ticket that adds or changes a vendor.
4. **Unknown prices are entered by the owner.** The engine's known prices stay as they are. Owner-entered prices are stored with the installation's budget state and the reviewed spending policy is re-rendered and applied without prompts. A price for a model whose tariff varies by context length or region is entered as the highest rate that tariff can reach, because the policy holds one fixed rate per kind of token. A job whose price is unknown is refused, not counted as zero.
5. **Every job is counted. "Not counted" is not offered.** The gateway holds its own caps on the same keys, people and team, and counts every call against them. Skipping only Keeper's comparison would still use up the allowance and could block other jobs. An uncounted job needs a separate design for that accounting and its own record. Until then the spending rules of ADR-0026 and ADR-0027 apply to every job unchanged.
6. **Apply rewrites the settings, restarts the gateway, then replaces the spending keys,** through the host-side helper ADR-0033 adds for connector keys. The order is: console → keeper (owner check) → host helper → the model-change command. It checks that the model's vendor has a key, that an agent with its own keys has one for the new vendor (decision 7), and that the job is priced, writes the settings, re-renders the gateway configuration, profile and policy, restarts the gateway and waits for it to report healthy. Then, where spending keys exist, it replaces them as ADR-0040 says, which also starts again the agents that were running.
   - **Before the first old key is switched off,** any failure, including a refusal by ADR-0040's checks, puts the previous settings, configuration, profile and policy back together and restarts the gateway on them.
   - **After the first old key is switched off,** nothing is put back. A replaced key cannot be restored. The change is finished forward, and running the command again carries on where it stopped (ADR-0040 §8).

   A correction to an entered price without changing the model goes the same way, once the owner confirms it. This amends ADR-0040 §4. The spending limits stay as they are.

   - **After a crash.** Before the first write, the change records a durable marker and keeps the previous settings, configuration, profile and policy, as ADR-0033 item 17 does. The marker is cleared only when the change is finished or put back. At startup, before the gateway is started, a marker left behind is reconciled from what the ledger and the key store record: if no old key has been switched off, the previous files are put back; if any has, the new files stay and the change is finished forward as above. A key counts as switched off as soon as the ledger records it, even if the key store does not yet. Such a half-finished switch-off (ADR-0040 §5) is first completed with `sudo lares budget recover`, and only then does the replacement carry on.

   Only one change runs at a time. An agent in the middle of a reply finishes first.
7. **An agent holds one own key per vendor.** An agent may hold its own provider key for each vendor (Anthropic, OpenAI, Mistral). The per-agent key record is keyed by agent and vendor, and admission picks the agent's key for the vendor of the alias being called. If a job would move to a vendor, and the agent has its own keys but none for that vendor, the change is refused before anything is written. The message names the agent and the key to add. There is no fallback to the installation's key. The console's per-agent key field becomes one field per vendor that has an installation key. A vendor's field also stays, with Remove, while any agent still has its own key for that vendor, also after the installation's key is gone. No agent's key is deleted unless the owner removes it. The test that covers this is required when the change lands.
8. **Only an extra vendor key can be removed.** The extra keys are the OpenAI and Mistral keys. Removing one is refused while a job uses its vendor; the message names the job to move first. Once no job uses that vendor, the connector page can remove its key. The main AI key (the Anthropic key) is never removed; it can only be replaced, as ADR-0033 says. This amends ADR-0033.
9. **Only the owner may make these changes,** and each change is logged as in plain-language point 8.

## Consequences

- The gateway's single-vendor rule is removed in three places: the gateway's admission contract, the box's gateway configuration, and the compose definition that held one model-provider key. Installations that use only one vendor render a byte-identical configuration, so nothing changes for them.
- A new vendor or a new recommended model needs a live probe and a release entry. It is not enough to list it.
- Changing the model interrupts agents for a few minutes. The console says so before Save. This is accepted as the cost of the simpler path.
- The console's picker depends on the vendor's model-list call. If the list cannot load, the console shows the recommended model with a line saying the list is unavailable.
- Budgets now depend on owner-entered prices. A wrong price is a money error, so this part is reviewed as money work, and the owner sees the price they entered.
- Follow-up work, in order: the gateway serving three vendors (profile version, compose, probes, recommended table); the host helper for the connector-key swap and model change; owner prices in the budget policy; the console's Models and keys picker; the per-agent key table keyed by agent and vendor (decision 7); OpenAI and Mistral keys on the connector form. Each is its own change under the review rules that apply to it.
