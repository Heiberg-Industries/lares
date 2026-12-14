/** Reviewed immutable prices, separate from the gateway's capability profile. No defaults,
 * vendor price lookup or tokenizer estimate is a spending authority. */
import {z} from 'zod';
import {canonicalBudgetMoney} from './budget-admission-store.js';
import {gatewayUsageSchema,type GatewayUsage} from './gateway-admission-protocol.js';
const SCALE=10n**18n,MILLION=1_000_000n;
const rate=z.string().refine(v=>{try{return canonicalBudgetMoney(v)===v&&moneyUnits(v)<=1_000_000n*SCALE;}catch{return false;}},'Invalid reviewed rate');
export const gatewayPricingSchema=z.object({
  version:z.literal(1),capabilityHash:z.string().regex(/^[a-f0-9]{64}$/),format:z.enum(['openai','anthropic','embedding']),
  // inputTokens bounds the TOTAL of all chargeable input categories. These are explicit
  // reviewed provider/capability bounds, never inferred from request byte count.
  limits:z.object({inputTokens:z.number().int().min(1).max(1_000_000_000),outputTokens:z.number().int().min(1).max(1_000_000_000)}).strict(),
  // Rates are USD per million tokens, canonical decimal strings. A supported tariff has
  // fixed rates for the complete reviewed context range; tiered/extra fees are unsupported.
  usdPerMillionTokens:z.object({input:rate,output:rate,cacheRead:rate,cacheWrite:rate}).strict(),
  // Present (true) only when this alias runs a vendor other than the installation's main one. An agent's own key belongs to the
  // main vendor, so such a job is refused before anything is reserved. Absent on every other alias, so their hashes do not move.
  otherVendor:z.literal(true).optional(),
  // Present (true) only when the owner chose "not counted" for this job. Such a job has no price: its rates are all zero, a call to it
  // reserves nothing and is charged nothing, and no spending limit refuses it. Absent on every other alias, so their hashes do not move.
  notCounted:z.literal(true).optional(),
}).strict().superRefine((p,ctx)=>{
  if(p.format==='openai'&&p.usdPerMillionTokens.cacheWrite!=='0')ctx.addIssue({code:'custom',message:'OpenAI cache writes are unsupported'});
  // An embedding is charged on input tokens alone; any other rate is not a real tariff of one.
  const r=p.usdPerMillionTokens;
  if(p.notCounted&&(p.format==='embedding'||Object.values(r).some(v=>v!=='0')))ctx.addIssue({code:'custom',message:'A job that is not counted has no prices'});
  if(p.format==='embedding'&&(r.output!=='0'||r.cacheRead!=='0'||r.cacheWrite!=='0'))ctx.addIssue({code:'custom',message:'Embeddings are priced on input tokens only'});
});
export type GatewayPricing=z.infer<typeof gatewayPricingSchema>;
function moneyUnits(value:string):bigint {const [a,b='']=canonicalBudgetMoney(value).split('.');return BigInt(a!)*SCALE+BigInt(b.padEnd(18,'0'));}
function amount(numerator:bigint):string {
  // Aggregate first, then round UP to the ledger's 10^-18 USD unit. Never truncate a
  // sub-unit positive charge or round each category independently.
  const units=(numerator+MILLION-1n)/MILLION;
  const fraction=(units%SCALE).toString().padStart(18,'0').replace(/0+$/,'');
  return canonicalBudgetMoney((units/SCALE).toString()+(fraction?'.'+fraction:''));
}
/** The ledger needs a positive figure on every key it records, so a job that is not counted carries the smallest unit it can hold.
 *  It is a marker only: a call to such a job reserves and is charged zero (see `gatewayReservedAmount`). */
export const NOT_COUNTED_MARKER='0.000000000000000001';
export function gatewayMaximumLiability(profile:GatewayPricing):string {
  const p=gatewayPricingSchema.parse(profile),r=p.usdPerMillionTokens;
  if(p.notCounted)return NOT_COUNTED_MARKER;
  const inputRates=(p.format==='embedding'?[r.input]:[r.input,r.cacheRead,...(p.format==='anthropic'?[r.cacheWrite]:[])]).map(moneyUnits);
  const highest=inputRates.reduce((a,b)=>a>b?a:b);
  const maximum=amount(BigInt(p.limits.inputTokens)*highest+BigInt(p.limits.outputTokens)*moneyUnits(r.output));
  if(maximum==='0')throw new Error('A positive maximum liability is required');
  return maximum;
}
/** What one call holds against the limits while it runs: nothing for a job that is not counted. */
export function gatewayReservedAmount(profile:GatewayPricing):string {
  const p=gatewayPricingSchema.parse(profile);
  return p.notCounted?'0':gatewayMaximumLiability(p);
}
export function gatewayActualAmount(profile:GatewayPricing,usage:GatewayUsage):string {
  const p=gatewayPricingSchema.parse(profile),u=gatewayUsageSchema.parse(usage),r=p.usdPerMillionTokens;
  if(p.notCounted)return '0';
  if(p.format==='openai'&&(u.cacheReadTokens>u.inputTokens||u.cacheWriteTokens!==0))throw new Error('Invalid OpenAI cache usage');
  if(p.format==='embedding'&&(u.outputTokens!==0||u.cacheReadTokens!==0||u.cacheWriteTokens!==0))throw new Error('Invalid embedding usage');
  const ordinary=BigInt(u.inputTokens)-(p.format==='openai'?BigInt(u.cacheReadTokens):0n);
  // Do not discard valid observed overages. Even counts above the reviewed maximum must
  // reach the ledger's over-reservation conflict/freeze path. Safe integers and bounded
  // rates keep all representable wire usage within budget_money's integral range.
  return amount(ordinary*moneyUnits(r.input)+BigInt(u.outputTokens)*moneyUnits(r.output)+BigInt(u.cacheReadTokens)*moneyUnits(r.cacheRead)+BigInt(u.cacheWriteTokens)*moneyUnits(r.cacheWrite));
}
