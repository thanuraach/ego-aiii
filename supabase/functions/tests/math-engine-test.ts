import { assertEquals, assert } from "jsr:@std/assert";
import { evaluateMathematics, type MathInput } from "../_shared/math-engine.ts";
function input(overrides: Partial<MathInput> = {}): MathInput {
  return {symbol:"BTCUSDT",timeframe:"15m",price:100,atr14:1,ema20:103,ema50:101,ema200:98,rsi14:58,macdHist:.8,adx14:28,plusDI:30,minusDI:12,volumeRatio:1.8,support:96,resistance:106,fibonacciLevels:[99.8,97.5,102.5],
    recentCandles:Array.from({length:25},(_,i)=>({open:99.9+i*.01,high:101+i*.01,low:99+i*.01,close:100+i*.01,volume:100+i})),
    higherTimeframeDirections:["LONG","LONG","LONG","WAIT"],last100Losses:[],...overrides};
}
Deno.test("invalid required indicator data returns WAIT",()=>{const r=evaluateMathematics(input({atr14:NaN}));assertEquals(r.decision,"WAIT");assertEquals(r.levels,null);assertEquals(r.dataQuality.ready,false);});
Deno.test("directional result includes correctly ordered protective levels",()=>{const r=evaluateMathematics(input());if(r.decision!=="WAIT"){assert(r.levels!==null);assert(r.levels.stopLoss<r.levels.entry);assert(r.levels.takeProfit>r.levels.entry);assert(r.levels.riskReward>=2);}});
Deno.test("insufficient higher timeframe evidence returns WAIT",()=>{const r=evaluateMathematics(input({higherTimeframeDirections:["LONG"]}));assertEquals(r.decision,"WAIT");});
Deno.test("volume field is labelled as candle activity proxy",()=>{const r=evaluateMathematics(input());assert(r.components.volumeActivity.note.includes("not order-book liquidity"));});
Deno.test("loss learning reports real sample count, not an assumed 100",()=>{const losses=Array.from({length:7},()=>({direction:"LONG" as const,reason_tags:["overbought"]}));const r=evaluateMathematics(input({rsi14:75,last100Losses:losses}));assertEquals(r.dataQuality.lossSamples,7);assert(r.reasons.some(x=>x.includes("7 losses")));});
Deno.test("eight scoring components are present",()=>{const r=evaluateMathematics(input());assertEquals(Object.keys(r.components).length,8);});
