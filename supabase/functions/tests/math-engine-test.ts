import { assertEquals, assert } from "jsr:@std/assert";
import { evaluateMathematics, type MathInput } from "../_shared/math-engine.ts";
function input(overrides: Partial<MathInput> = {}): MathInput {
  return {symbol:"BTCUSDT",timeframe:"15m",price:100,atr14:1,ema20:103,ema50:101,ema200:98,rsi14:58,macdHist:.8,adx14:28,plusDI:30,minusDI:12,volumeRatio:1.8,support:96,resistance:106,fibonacciLevels:[99.8,97.5,102.5],
    recentCandles:Array.from({length:25},(_,i)=>({open:99.9+i*.01,high:101+i*.01,low:99+i*.01,close:100+i*.01,volume:100+i})),
    candleOrder:"oldest_to_newest",higherTimeframeDirections:["LONG","LONG","LONG","WAIT"],last100Losses:[],...overrides};
}
Deno.test("invalid required indicator data returns WAIT",()=>{const r=evaluateMathematics(input({atr14:NaN}));assertEquals(r.decision,"WAIT");assertEquals(r.levels,null);assertEquals(r.dataQuality.ready,false);assert(r.dataQuality.missing.includes("atr_volatility_regime")===false);});
Deno.test("directional result includes correctly ordered protective levels",()=>{const r=evaluateMathematics(input());if(r.decision!=="WAIT"){assert(r.levels!==null);assert(r.levels.stopLoss<r.levels.entry);assert(r.levels.takeProfit>r.levels.entry);assert(r.levels.riskReward>=2);}});
Deno.test("insufficient higher timeframe evidence returns WAIT and reports missing field",()=>{const r=evaluateMathematics(input({higherTimeframeDirections:["LONG"]}));assertEquals(r.decision,"WAIT");assert(r.dataQuality.missing.includes("higherTimeframeDirections>=3"));});
Deno.test("volume field is labelled as directional candle activity proxy",()=>{const r=evaluateMathematics(input());assert(r.components.volumeActivity.note.includes("not order-book liquidity"));});
Deno.test("loss learning reports real sample count, not an assumed 100",()=>{const losses=Array.from({length:7},()=>({direction:"LONG" as const,reason_tags:["overbought"]}));const r=evaluateMathematics(input({rsi14:75,last100Losses:losses}));assertEquals(r.dataQuality.lossSamples,7);assert(r.reasons.some(x=>x.includes("7 losses")));});
Deno.test("eight scoring components are present",()=>{const r=evaluateMathematics(input());assertEquals(Object.keys(r.components).length,8);});
Deno.test("ADX and DI contribute to the correct trend direction",()=>{const up=evaluateMathematics(input({adx14:30,plusDI:35,minusDI:10}));const down=evaluateMathematics(input({adx14:30,plusDI:10,minusDI:35,ema20:97,ema50:99,ema200:102}));assert(up.components.trend.long>up.components.trend.short);assert(down.components.trend.short>down.components.trend.long);});
Deno.test("neutral volatility and loss learning do not inflate both sides",()=>{const r=evaluateMathematics(input({last100Losses:[]}));assertEquals(r.components.volatility.long,0);assertEquals(r.components.volatility.short,0);assertEquals(r.components.lossLearning.long,0);assertEquals(r.components.lossLearning.short,0);});
Deno.test("newest-to-oldest candle input is normalized before price-action scoring",()=>{const base=input();const reversed=evaluateMathematics(input({recentCandles:[...base.recentCandles].reverse(),candleOrder:"newest_to_oldest"}));const normal=evaluateMathematics(base);assertEquals(reversed.components.fibonacciPriceAction.long,normal.components.fibonacciPriceAction.long);assertEquals(reversed.components.fibonacciPriceAction.short,normal.components.fibonacciPriceAction.short);});
Deno.test("missing or invalid evidence is listed and forces WAIT",()=>{const r=evaluateMathematics(input({volumeRatio:null,resistance:null}));assertEquals(r.decision,"WAIT");assert(r.dataQuality.missing.includes("volumeRatio"));assert(r.dataQuality.missing.includes("resistance_above_price"));});
Deno.test("unknown candle order is reported and forces WAIT",()=>{const r=evaluateMathematics(input({candleOrder:"unknown" as MathInput["candleOrder"]}));assertEquals(r.decision,"WAIT");assert(r.dataQuality.missing.includes("candleOrder"));});

Deno.test("untagged historical losses never grant positive loss-learning points",()=>{
  const losses=Array.from({length:30},()=>({direction:"LONG" as const}));
  const r=evaluateMathematics(input({rsi14:75,last100Losses:losses}));
  assertEquals(r.dataQuality.lossSamples,30);
  assertEquals(r.dataQuality.lossLearningApplied,false);
  assertEquals(r.components.lossLearning.long,0);
  assertEquals(r.components.lossLearning.short,0);
});

Deno.test("risk factors are exposed as tags for future Mathematics loss learning",()=>{
  const r=evaluateMathematics(input({rsi14:75,volumeRatio:0.4}));
  assert(r.riskTags.includes("overbought"));
  assert(r.riskTags.includes("weak_volume_confirmation"));
});
Deno.test("five tagged losses can activate the bounded learning penalty",()=>{
  const losses=Array.from({length:5},()=>({direction:"LONG" as const,reason_tags:["overbought"]}));
  const r=evaluateMathematics(input({rsi14:75,last100Losses:losses}));
  assertEquals(r.dataQuality.lossLearningApplied,true);
  assert(r.components.lossLearning.long<10);
});
