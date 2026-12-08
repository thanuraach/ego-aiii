/* EGO AI III | Independent 9/20 EMA Pullback Engine v1.1
 * Read-only analysis only. Does not write signals, create paper trades, or place Binance orders.
 * v1.1 changes vs v1.0:
 *  - Higher-timeframe trend filter (5m/15m -> 1h, 1h -> 4h, 4h -> 1d)
 *  - Stronger EMA separation (0.15 ATR, was 0.05)
 *  - Breakout candle volume filter (>= 1.2x 20-candle average)
 *  - Volatility filter (skips dead or extreme markets)
 *  - Fresh-signal check (breakout must be on the last 2 closed candles)
 *  - Wider stop buffer (0.3 ATR, was 0.15) and max stop distance 3% (was 5%)
 *  - Position sizing helper: risk 1% of balance, leverage capped at 5x
 */
(function(root){
  "use strict";
  const API="https://fapi.binance.com/fapi/v1/klines";
  const INTERVALS=["5m","15m","1h","4h"];
  const HTF={"5m":"1h","15m":"1h","1h":"4h","4h":"1d"};
  const CFG=Object.freeze({
    sepAtr:0.15, stopBufAtr:0.3, maxRiskPct:0.03,
    volLen:20, volMult:1.2,
    minAtrPct:0.001, maxAtrPct:0.04,
    freshBars:1, rr:2, leverageCap:5, riskPerTradePct:1
  });

  const ema=(v,n)=>{const a=Array(v.length).fill(null);if(v.length<n)return a;let s=0;for(let i=0;i<n;i++)s+=v[i];a[n-1]=s/n;const k=2/(n+1);for(let i=n;i<v.length;i++)a[i]=v[i]*k+a[i-1]*(1-k);return a;};
  const atr=(c,n=14)=>{const t=c.map((x,i)=>i?Math.max(x.h-x.l,Math.abs(x.h-c[i-1].c),Math.abs(x.l-c[i-1].c)):x.h-x.l),a=Array(t.length).fill(null);if(t.length<n)return a;let s=0;for(let i=0;i<n;i++)s+=t[i];a[n-1]=s/n;for(let i=n;i<t.length;i++)a[i]=(a[i-1]*(n-1)+t[i])/n;return a;};

  // Higher-timeframe trend: UP / DOWN / FLAT
  function htfTrend(c){
    const closes=c.map(x=>x.c),e20=ema(closes,20),e50=ema(closes,50),i=c.length-1;
    if(i<55||e50[i]==null||e20[i-3]==null)return"FLAT";
    if(closes[i]>e50[i]&&e20[i]>e50[i]&&e20[i]>e20[i-3])return"UP";
    if(closes[i]<e50[i]&&e20[i]<e50[i]&&e20[i]<e20[i-3])return"DOWN";
    return"FLAT";
  }

  function assess(c,f,s,a,side,trend){
    const n=c.length,last=n-1,long=side==="LONG",crossStart=Math.max(1,last-12);
    const checks={trend:null,volatility:null,crossover:null,slope:null,separation:null,pullback:null,rejection:null,breakout:null,volume:null};

    checks.trend=long?trend==="UP":trend==="DOWN";
    if(!checks.trend)return{side,valid:false,checks,reason:"Higher-timeframe trend does not support "+side+" (trend: "+trend+")."};

    const atrPct=a[last]!=null?a[last]/c[last].c:null;
    checks.volatility=atrPct!=null&&atrPct>=CFG.minAtrPct&&atrPct<=CFG.maxAtrPct;
    if(!checks.volatility)return{side,valid:false,checks,reason:"Volatility outside the allowed range (too quiet or too wild)."};

    let cross=-1;
    for(let i=last;i>=crossStart;i--){if(long?f[i-1]<=s[i-1]&&f[i]>s[i]:f[i-1]>=s[i-1]&&f[i]<s[i]){cross=i;break;}}
    checks.crossover=cross>=0;
    if(cross<0)return{side,valid:false,checks,reason:"No recent EMA crossover in the last 12 closed candles."};

    const base=Math.max(cross,last-3),sep=Math.abs(f[last]-s[last]),oldSep=Math.abs(f[base]-s[base]);
    checks.slope=long?f[last]>f[base]&&s[last]>s[base]:f[last]<f[base]&&s[last]<s[base];
    checks.separation=(long?f[last]>s[last]:f[last]<s[last])&&sep>oldSep&&a[last]!=null&&sep>=a[last]*CFG.sepAtr;
    if(!checks.slope||!checks.separation)return{side,valid:false,checks,reason:"EMA slope or separation confirmation failed."};

    for(let p=Math.max(cross+1,last-10,20);p<last;p++){
      const top=Math.max(f[p],s[p]),bot=Math.min(f[p],s[p]),touch=c[p].l<=top&&c[p].h>=bot;
      const held=long?c[p].c>=s[p]:c[p].c<=s[p];if(!touch||!held)continue;checks.pullback=true;
      let rej=-1;for(let r=p;r<=Math.min(last-1,p+2);r++){if(long?c[r].c>f[r]&&c[r].c>c[r].o:c[r].c<f[r]&&c[r].c<c[r].o){rej=r;break;}}
      if(rej<0)continue;checks.rejection=true;
      const prior=c.slice(Math.max(0,p-5),p);if(prior.length<2)continue;
      const swing=long?Math.max(...prior.map(x=>x.h)):Math.min(...prior.map(x=>x.l));
      // Only accept a fresh breakout on the most recent closed candles.
      for(let k=Math.max(rej+1,last-CFG.freshBars);k<=last;k++){
        if(!(long?c[k].c>swing:c[k].c<swing))continue;checks.breakout=true;
        const vols=c.slice(Math.max(0,k-CFG.volLen),k).map(x=>x.v),avgVol=vols.reduce((x,y)=>x+y,0)/(vols.length||1);
        checks.volume=vols.length>=10&&c[k].v>=avgVol*CFG.volMult;
        if(!checks.volume)return{side,valid:false,checks,reason:"Breakout volume is too weak (below "+CFG.volMult+"x average)."};
        const entry=c[k].c,segment=c.slice(p,k+1),extreme=long?Math.min(...segment.map(x=>x.l)):Math.max(...segment.map(x=>x.h));
        const buf=(a[k]||entry*.002)*CFG.stopBufAtr;
        const stop=long?extreme-buf:extreme+buf,risk=Math.abs(entry-stop);
        if(!Number.isFinite(risk)||risk<=0||risk>entry*CFG.maxRiskPct)return{side,valid:false,checks,reason:"Stop distance failed safety validation."};
        return{side,valid:true,checks,crossIndex:cross,pullbackIndex:p,rejectionIndex:rej,breakoutIndex:k,swingLevel:swing,entry,stopLoss:stop,takeProfit:long?entry+CFG.rr*risk:entry-CFG.rr*risk,riskReward:CFG.rr,leverageCap:CFG.leverageCap,signalCandleCloseTime:new Date(c[k].t).toISOString(),reason:"All conditions passed on a closed candle."};
      }
    }
    if(checks.pullback===null)checks.pullback=false;
    if(checks.pullback&&checks.rejection===null)checks.rejection=false;
    if(checks.rejection&&checks.breakout===null)checks.breakout=false;
    return{side,valid:false,checks,reason:!checks.pullback?"No controlled EMA-zone pullback.":!checks.rejection?"EMA-zone rejection not confirmed.":"No fresh close beyond the pre-pullback minor swing."};
  }

  // Position size so that hitting the stop loses riskPct% of balance; leverage never exceeds the cap.
  function sizing(balance,entry,stop,riskPct){
    const bal=+balance,pct=riskPct==null?CFG.riskPerTradePct:+riskPct,dist=Math.abs(entry-stop);
    if(!(bal>0)||!(dist>0)||!(pct>0))return null;
    let qty=(bal*pct/100)/dist,capped=false;
    const maxQty=bal*CFG.leverageCap/entry;
    if(qty>maxQty){qty=maxQty;capped=true;}
    const notional=qty*entry;
    return{quantity:qty,notional,leverage:notional/bal,riskAmount:qty*dist,riskPctActual:qty*dist/bal*100,leverageCapped:capped};
  }

  async function klines(sym,iv,limit){
    const res=await fetch(API+"?symbol="+encodeURIComponent(sym)+"&interval="+iv+"&limit="+limit,{cache:"no-store"});
    if(!res.ok)throw Error("Binance candle API HTTP "+res.status);
    const raw=await res.json();if(!Array.isArray(raw)||raw.length<60)throw Error("Insufficient candle history.");
    // Drop the currently-forming candle to prevent intrabar/repainting signals.
    return raw.slice(0,-1).map(k=>({t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]})).filter(x=>[x.t,x.o,x.h,x.l,x.c,x.v].every(Number.isFinite));
  }

  async function analyze(symbol,interval,opts){
    const sym=String(symbol||"BTCUSDT").toUpperCase(),iv=String(interval||"15m"),o=opts||{};
    if(!/^[A-Z0-9]{3,25}USDT$/.test(sym))throw Error("Invalid USDT-M symbol.");
    if(!INTERVALS.includes(iv))throw Error("Interval must be 5m, 15m, 1h, or 4h.");
    const [c,hc]=await Promise.all([klines(sym,iv,250),klines(sym,HTF[iv],250)]);
    const closes=c.map(x=>x.c),f=ema(closes,9),s=ema(closes,20),a=atr(c),trend=htfTrend(hc);
    const long=assess(c,f,s,a,"LONG",trend),short=assess(c,f,s,a,"SHORT",trend),setup=long.valid?long:short.valid?short:null;
    const size=setup&&o.balance?sizing(o.balance,setup.entry,setup.stopLoss,o.riskPct):null;
    return{engine:"9/20 EMA Pullback",version:"1.1.0",symbol:sym,interval:iv,htfInterval:HTF[iv],htfTrend:trend,decision:setup?setup.side:"WAIT",setup,sizing:size,diagnostics:{long,short,lastClosedCandle:new Date(c[c.length-1].t).toISOString(),candles:c.length},config:CFG,safety:{readOnly:true,signalWritten:false,paperTradeCreated:false,realOrderSubmitted:false,leverageCap:CFG.leverageCap}};
  }

  root.EgoEmaPullback=Object.freeze({version:"1.1.0",config:CFG,analyze,sizing});
})(window);
