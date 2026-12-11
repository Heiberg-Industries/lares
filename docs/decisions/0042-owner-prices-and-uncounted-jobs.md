# ADR 0042 — Owner-entered prices for any model, and an explicit "Not counted" choice per job

**Date:** 2026-12-11
**Status:** Accepted 2026-12-11 (owner ruling). Owner-entered prices are built. The "Not counted" enforcement is accepted and **not yet built**; see Build state.
**Amends:** ADR-0034 decision 5 ("Every job is counted. 'Not counted' is not offered."). Reconciles with ADR-0026, ADR-0027 and ADR-0040, which stay in force for every counted job.

## In plain language

1. The owner may pick any model for a job. Spending limits need a price for the model. If Lares has no price in its own table, the owner types the prices in (US dollars per million tokens: input, output, and cache read and write where the vendor charges for them).
2. The owner may instead choose **Not counted** for one job. The owner is told, in plain words, that this job can then spend without any limit. It is never the default and is never chosen for the owner.
3. A job set to Not counted skips the spending check completely. Its calls hold nothing and charge nothing against the installation limit or any person's limit. Reports show the job as "not counted", never as zero spend.
4. Jobs whose model did not change keep their prices and their limits exactly as before.

## Decision

1. **Typed prices live with the installation, never in the engine's table.** They are saved in the installation's budget state (`aliasPrices`). The engine's `SUGGESTED_PRICES` stays the engine's own reviewed table, and nothing typed by an owner is ever written into it.
2. **Typed prices apply without the interactive prompt.** `lares models set --<job>-model <provider/model> --<job>-prices <input,output,cacheRead,cacheWrite>` re-renders the reviewed policy and goes on through the ordinary change (ADR-0034 §6, ADR-0040). Prices can be typed only for a job that is being moved in the same command.
3. **The owner is told what a typed price means.** Spending limits count against exactly these rates, so the owner enters the highest rate the model is charged for any prompt length or region (ADR-0034 §4). A wrong price is a money error; the owner sees the price that was entered before the change is confirmed.
4. **Not counted is a field of the reviewed policy, per job.** A job marked this way has no price and no hold. The gateway does not ask the keeper to hold or charge anything for it, and reports label it "not counted". The warning in point 2 above is required wherever the choice is offered.
5. **Never a default, never silent.** A job without a known price is refused until the owner either types prices or explicitly chooses Not counted. A missing price is never treated as zero.

## Build state

- Built now: typed prices per job on `lares models set`, kept in `aliasPrices`, with the table untouched and carry-over unchanged for jobs whose model did not change.
- Not built yet: the Not counted field in the reviewed policy, its handling at the keeper and the gateway (a call for such a job needs its provider key without a ledger hold), and the "not counted" label in reports. This touches the grant protocol and the gateway image, so it ships as its own change with its own live probe and the money-path review.

## Consequences

- An uncounted job can spend without limit. That is the owner's choice and the reason for the required warning.
- The change that builds Not counted must prove, in CI, that an uncounted job holds and charges nothing and that every counted job is unaffected.
