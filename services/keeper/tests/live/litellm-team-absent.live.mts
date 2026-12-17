/** Hand-run native probe, never part of `pnpm test`. It settles two guesses the repair path in
 * `lib/budget-native-provisioning.ts` makes about the gateway, against an explicitly disposable target:
 *   1. `GET /health/readiness` answers 200 without any key once the gateway is up.
 *   2. `GET /team/info?team_id=<unknown id>` answers 404 with a body that names "Team not found" and the id,
 *      which `readTeamPolicy` reports as `absent`.
 * It creates nothing. Output is fixed case names and outcomes only.
 *
 * Required environment:
 *   LARES_DISPOSABLE_GATEWAY=1  explicit confirmation that the target is disposable
 *   GATEWAY_URL                 origin only, for example http://127.0.0.1:4000
 *   GATEWAY_MASTER_KEY_FILE     protected regular file containing the admin key
 *
 * Run: pnpm -C services/keeper exec tsx tests/live/litellm-team-absent.live.mts
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { BudgetNativeCredentialClient } from "../../lib/budget-native-client.js";

if (process.env.LARES_DISPOSABLE_GATEWAY !== "1") { console.log("fixture-guard: refused"); process.exit(2); }
const url = process.env.GATEWAY_URL ?? "", keyFile = process.env.GATEWAY_MASTER_KEY_FILE ?? "";
const client = new BudgetNativeCredentialClient(url, readFileSync(keyFile, "utf8").trim());
const ready = await client.gatewayReady();
console.log(`readiness: ${ready ? "ANSWERS" : "NO ANSWER"}`);
const absent = await client.readTeamPolicy({ teamId: randomUUID(), teamMaxBudget: 1, teamBudgetDuration: "1d", teamModels: ["probe"] });
console.log(`unknown team: ${absent.kind === "absent" ? "ABSENT (as assumed)" : `reported ${absent.kind}`}`);
process.exit(ready && absent.kind === "absent" ? 0 : 1);
