export type Direction = "LONG" | "SHORT" | "WAIT";
export type CandleOrder = "oldest_to_newest" | "newest_to_oldest";
export interface MathCandle { open?: number; high: number; low: number; close: number; volume: number; }
export interface LossRecord { direction?: "LONG" | "SHORT"; reason_tags?: string[]; }
export interface MathInput {
  symbol: string; timeframe: string; price: number; atr14: number;
  ema20: number; ema50: number; ema200: number; rsi14: number;
  macdHist: number; adx14: number; plusDI: number; minusDI: number;
  volumeRatio: number | null; support: number | null; resistance: number | null;
  fibonacciLevels: number[]; recentCandles: MathCandle[];
  candleOrder: CandleOrder;
  higherTimeframeDirections: Direction[]; last100Losses: LossRecord[];
  minimumRiskReward?: number; riskDistanceAtr?: number;
}
export interface MathResult {
  engine: "EGO_MATHEMATICS"; version: 1; decision: Direction;
  scores: { long: number; short: number; max: 100 };
  components: Record<string, { long: number; short: number; max: number; note: string }>;
  levels: null | { entry: number; stopLoss: number; takeProfit: number; riskReward: number; riskDistance: number; rewardDistance: number };
  dataQuality: { ready: boolean; missing: string[]; lossSamples: number; lossLearningApplied: boolean };\n  riskTags: string[];
  reasons: string[];
}
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const round = (n: number, digits = 4) => Number(n.toFixed(digits));
function emptyResult(input: MathInput, missing: string[]): MathResult {
  return { engine:"EGO_MATHEMATICS", version:1, decision:"WAIT", scores:{long:0,short:0,max:100},
    components:{}, levels:null, dataQuality:{ready:false,missing,lossSamples:Math.min(input.last100Losses?.length ?? 0,100),lossLearningApplied:false}, riskTags:[],
    reasons:["Insufficient or invalid input; conservative WAIT."] };
}
function lossPenalty(losses: LossRecord[], direction: "LONG"|"SHORT", tags: string[]): number {
  const sample=losses.slice(0,100).filter(x=>Array.isArray(x.reason_tags) && x.reason_tags.length>0);
  if(sample.length<5 || !tags.length) return 0;
  const matching=sample.filter(x=>(x.reason_tags??[]).some(t=>tags.includes(t))).length;
  const directional=sample.filter(x=>x.direction===direction && (x.reason_tags??[]).some(t=>tags.includes(t))).length;
  return round(clamp(matching/sample.length*10 + directional/sample.length*2,0,10),2);
}
export function evaluateMathematics(input: MathInput): MathResult {
  const required:Array<[string,unknown]>=[["price",input.price],["atr14",input.atr14],["ema20",input.ema20],["ema50",input.ema50],["ema200",input.ema200],["rsi14",input.rsi14],["macdHist",input.macdHist],["adx14",input.adx14],["plusDI",input.plusDI],["minusDI",input.minusDI]];
  const missing=required.filter(([,v])=>!finite(v)).map(([k])=>k);
  if(missing.length || input.price<=0 || input.atr14<=0 || input.rsi14<0 || input.rsi14>100)
    return emptyResult(input,missing.length?missing:["valid_price_atr_or_rsi"]);
  const minRR=finite(input.minimumRiskReward)&&input.minimumRiskReward>0?input.minimumRiskReward:2;
  const stopAtr=finite(input.riskDistanceAtr)&&input.riskDistanceAtr>0?input.riskDistanceAtr:1.5;
  const price=input.price, atr=input.atr14, tags:string[]=[], reasons:string[]=[];
  const L:Record<string,number>={}, S:Record<string,number>={};
  const candles=input.recentCandles??[];
  const ordered=input.candleOrder==="oldest_to_newest"?candles:[...candles].reverse();
  const last=ordered.at(-1), prev=ordered.at(-2);
  // 1 Trend (20): EMA alignment 12, directional ADX/DI 4, higher-timeframe votes 4.
  L.trend=(price>input.ema50?5:0)+(input.ema20>input.ema50?4:0)+(price>input.ema200?3:0);
  S.trend=(price<input.ema50?5:0)+(input.ema20<input.ema50?4:0)+(price<input.ema200?3:0);
  if(input.adx14>=20 && input.plusDI>input.minusDI) L.trend+=4;
  else if(input.adx14>=20 && input.minusDI>input.plusDI) S.trend+=4;
  else reasons.push("ADX/DI has no confirmed directional trend contribution.");
  const htf=input.higherTimeframeDirections??[], hl=htf.filter(x=>x==="LONG").length, hs=htf.filter(x=>x==="SHORT").length;
  if(htf.length){L.trend+=4*hl/htf.length;S.trend+=4*hs/htf.length;} else reasons.push("Higher-timeframe votes unavailable; trend score is partial.");
  // 2 Support / Resistance (15): available room in ATR units.
  const up=finite(input.resistance)&&input.resistance>price?(input.resistance-price)/atr:null;
  const down=finite(input.support)&&input.support<price?(price-input.support)/atr:null;
  L.structure=up===null?0:up>=2?15:up>=1.25?10:up>=.75?5:0;
  S.structure=down===null?0:down>=2?15:down>=1.25?10:down>=.75?5:0;
  if(up===null||down===null) reasons.push("One or both opposing support/resistance levels unavailable or on the wrong side of price.");
  // 3 RSI + MACD momentum (15).
  L.momentum=(input.rsi14>=50&&input.rsi14<=68?8:0)+(input.macdHist>0?7:0);
  S.momentum=(input.rsi14<=50&&input.rsi14>=32?8:0)+(input.macdHist<0?7:0);
  if(input.rsi14>=70) tags.push("overbought");
  if(input.rsi14<=30) tags.push("oversold");
  if((input.macdHist>0&&input.rsi14<50)||(input.macdHist<0&&input.rsi14>50)) tags.push("momentum_conflict");\n  if(!finite(vr) || vr < 0.8) tags.push("weak_volume_confirmation");\n  if(up !== null && up < 0.75) tags.push("resistance_too_close");\n  if(down !== null && down < 0.75) tags.push("support_too_close");\n  if(htf.length >= 3 && hl > hs && hs > 0) tags.push("higher_timeframe_conflict");\n  if(htf.length >= 3 && hs > hl && hl > 0) tags.push("higher_timeframe_conflict");
  // 4 Volume activity proxy (10): directional candle confirmation, not order-book liquidity.
  const vr=input.volumeRatio, candleBull=!!last&&finite(last.open)&&last.close>last.open, candleBear=!!last&&finite(last.open)&&last.close<last.open;
  L.volume=finite(vr)&&vr>=.8&&candleBull?(vr>=1.5?10:vr>=1.15?7:4):0;
  S.volume=finite(vr)&&vr>=.8&&candleBear?(vr>=1.5?10:vr>=1.15?7:4):0;
  if(!finite(vr)) reasons.push("Volume ratio unavailable; no volume points awarded.");
  // 5 ATR volatility (10): risk-quality gate only; it must not inflate both directional scores.
  const atrPct=atr/price*100, volatilityReady=atrPct>=.1&&atrPct<=8;
  L.volatility=0; S.volatility=0;
  if(!volatilityReady) { tags.push("extreme_or_low_volatility"); reasons.push("ATR volatility is outside the accepted risk regime; decision gated to WAIT."); }
  // 6 Fibonacci + price action (10).
  const fibs=(input.fibonacciLevels??[]).filter(finite);
  const fib=fibs.length?fibs.reduce((a,b)=>Math.abs(a-price)<Math.abs(b-price)?a:b):null;
  const near=fib!==null&&Math.abs(fib-price)<=.5*atr;
  const bull=!!last&&finite(last.open)&&last.close>last.open&&(!prev||last.close>=prev.close);
  const bear=!!last&&finite(last.open)&&last.close<last.open&&(!prev||last.close<=prev.close);
  L.priceAction=(near&&bull?5:0)+(bull?5:0); S.priceAction=(near&&bear?5:0)+(bear?5:0);
  if(!fibs.length) reasons.push("Fibonacci levels unavailable; component is partial.");
  // 7 Actual risk/reward (10): reward distance is capped by available opposing-level room.
  const risk=stopAtr*atr, cap=2.5*risk;
  const longReward=up===null?cap:Math.min(cap,up*atr), shortReward=down===null?cap:Math.min(cap,down*atr);
  const longRR=longReward/risk, shortRR=shortReward/risk;
  L.riskReward=longRR>=minRR?10:longRR>=minRR*.8?5:0;
  S.riskReward=shortRR>=minRR?10:shortRR>=minRR*.8?5:0;
  // 8 Learning (10): only award learning credit when a usable loss sample exists and no matching pattern penalty applies.
  const losses=(input.last100Losses??[]).slice(0,100);
  const lossSamples=losses.length;
  const taggedLossSamples=losses.filter(x=>Array.isArray(x.reason_tags)&&x.reason_tags.length>0).length;
  const learning=taggedLossSamples>=5&&tags.length>0;
  L.lossLearning=learning?10-lossPenalty(losses,"LONG",tags):0;
  S.lossLearning=learning?10-lossPenalty(losses,"SHORT",tags):0;
  if(lossSamples<100) reasons.push("Loss-learning sample contains "+lossSamples+" losses; fewer than 100 are available.");
  const total=(x:Record<string,number>)=>round(Object.values(x).reduce((a,b)=>a+b,0),2);
  const long=total(L), short=total(S);
  const evidenceMissing:string[]=[];
  if(candles.length<20) evidenceMissing.push("recentCandles>=20");
  if(input.candleOrder!=="oldest_to_newest"&&input.candleOrder!=="newest_to_oldest") evidenceMissing.push("candleOrder");
  if(htf.filter(x=>x==="LONG"||x==="SHORT").length<3) evidenceMissing.push("higherTimeframeDirections>=3");
  if(!finite(vr)) evidenceMissing.push("volumeRatio");
  if(up===null) evidenceMissing.push("resistance_above_price");
  if(down===null) evidenceMissing.push("support_below_price");
  if(!volatilityReady) evidenceMissing.push("atr_volatility_regime");
  const enough=evidenceMissing.length===0;
  if(evidenceMissing.length) reasons.push("Missing decision evidence: "+evidenceMissing.join(", ")+".");
  let decision:Direction="WAIT";
  if(enough&&long>=70&&long-short>=10&&input.rsi14<70&&longRR>=minRR) decision="LONG";
  else if(enough&&short>=70&&short-long>=10&&input.rsi14>30&&shortRR>=minRR) decision="SHORT";
  else reasons.push("Evidence threshold not met; decision remains WAIT.");
  let levels:MathResult["levels"]=null;
  if(decision==="LONG") levels={entry:round(price,8),stopLoss:round(price-risk,8),takeProfit:round(price+longReward,8),riskReward:round(longRR,3),riskDistance:round(risk,8),rewardDistance:round(longReward,8)};
  if(decision==="SHORT") levels={entry:round(price,8),stopLoss:round(price+risk,8),takeProfit:round(price-shortReward,8),riskReward:round(shortRR,3),riskDistance:round(risk,8),rewardDistance:round(shortReward,8)};
  const c=(l:number,s:number,max:number,note:string)=>({long:round(l,2),short:round(s,2),max,note});
  return {engine:"EGO_MATHEMATICS",version:1,decision,scores:{long,short,max:100},components:{
    trend:c(L.trend,S.trend,20,"EMA alignment, ADX/DI direction and higher-timeframe votes"),
    supportResistance:c(L.structure,S.structure,15,"ATR-normalized room to opposing levels"),
    momentum:c(L.momentum,S.momentum,15,"RSI regime and MACD histogram"),
    volumeActivity:c(L.volume,S.volume,10,"Directional candle-volume proxy; not order-book liquidity"),
    volatility:c(L.volatility,S.volatility,10,"Risk gate only; no neutral points added to either direction"),
    fibonacciPriceAction:c(L.priceAction,S.priceAction,10,"Fibonacci proximity plus candle direction"),
    riskReward:c(L.riskReward,S.riskReward,10,"Target room divided by stop distance"),
    lossLearning:c(L.lossLearning,S.lossLearning,10,"Learning credit only with usable loss samples and current risk tags")},
    levels,dataQuality:{ready:enough,missing:evidenceMissing,lossSamples,lossLearningApplied:learning},riskTags:[...new Set(tags)],reasons};
}
