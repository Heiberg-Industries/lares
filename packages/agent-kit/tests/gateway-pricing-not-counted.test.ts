import {describe,expect,it} from 'vitest';
import {gatewayPricingSchema,gatewayMaximumLiability,gatewayActualAmount,gatewayReservedAmount,NOT_COUNTED_MARKER} from '../src/gateway-pricing.js';

const priced={version:1,capabilityHash:'a'.repeat(64),format:'openai',limits:{inputTokens:1000,outputTokens:1000},usdPerMillionTokens:{input:'10',output:'90',cacheRead:'5',cacheWrite:'0'}};
const zero={input:'0',output:'0',cacheRead:'0',cacheWrite:'0'};
const uncounted={...priced,usdPerMillionTokens:zero,notCounted:true};
const usage={inputTokens:5_000_000,outputTokens:5_000_000,cacheReadTokens:10,cacheWriteTokens:0};

describe('a job the owner chose not to count',()=>{
  it('reserves nothing, charges nothing whatever the usage, and carries a positive marker only for the ledger',()=>{
    const p=gatewayPricingSchema.parse(uncounted);
    expect(gatewayReservedAmount(p)).toBe('0');
    expect(gatewayMaximumLiability(p)).toBe(NOT_COUNTED_MARKER);
    expect(gatewayActualAmount(p,usage)).toBe('0');
  });
  it('leaves a priced job exactly as it was: its hold and its charge are real, and it has no flag',()=>{
    const p=gatewayPricingSchema.parse(priced);
    expect('notCounted' in p).toBe(false);
    expect(gatewayReservedAmount(p)).toBe('0.1');
    expect(gatewayMaximumLiability(p)).toBe('0.1');
    expect(gatewayActualAmount(p,{inputTokens:100,outputTokens:100,cacheReadTokens:40,cacheWriteTokens:0})).toBe('0.0098');
  });
  it('is never a priced job in disguise: any rate, an embedding or a false flag is refused',()=>{
    expect(()=>gatewayPricingSchema.parse({...uncounted,usdPerMillionTokens:{...zero,output:'1'}})).toThrow(/no prices/);
    expect(()=>gatewayPricingSchema.parse({...uncounted,format:'embedding'})).toThrow(/no prices/);
    expect(()=>gatewayPricingSchema.parse({...uncounted,notCounted:false})).toThrow();
    // Without the flag, all-zero rates are still refused, so a missing price is never read as free.
    expect(()=>gatewayMaximumLiability({...priced,usdPerMillionTokens:zero} as never)).toThrow(/positive maximum liability/);
  });
});
