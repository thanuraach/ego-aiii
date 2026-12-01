/* EGO AI III | Independent 9/20 EMA Pullback Engine v1.0
 * Read-only analysis only. Does not modify the existing eight Mathematics engines,
 * write signals, create paper trades, or place Binance orders.
 */
(function(root){
  "use strict";
  const API="https://fapi.binance.com/fapi/v1/klines";
  const INTERVALS=["5m","15m","1h","4h"];
  const ema=(v,n)=>{const a=Array(v.length).fill(null);if(v.length<n)return a;let s=0;for(let i=0;i<n;i++)s+=v[i];a[n-1]=s/n;const k=2/(n+1);for(let i=n;i<v.length;i++)a[i]=v[i]*k+a[i-1]*(1-k);return a;};
  const atr=(c,n=14)=>{const t=c.map((x,i)=>i?Math.max(x.h-x.l,Math.abs(x.h-c[i-1].c),Math.abs(x.l-c[i-1].c)):x.h-x.l),a=Array(t.length).fill(null);if(t.length<n)return a;let s=0;for(let i=0;i<n;i++)s+=t[i];a[n-1]=s/n;for(let i=n;i<t.length;i++)a[i]=(a[i-1]*(n-1)+t[i])/n;return a;};
  function assess(c,f,s,a,side){
    const n=c.length,last=n-1,long=side==="LONG",crossStart=Math.max(1,last-12);let cross=-1;
    for(let i=last;i>=crossStart;i--){if(long?f[i-1]<=s[i-1]&&f[i]>s[i]:f[i-1]>=s[i-1]&&f[i]<s[i]){cross=i;break;}}
    const checks={crossover:cross>=0,slope:null,separation:null,pullback:null,rejection:null,breakout:null};
    if(cross<0)return{side,valid:false,checks,reason:"No recent EMA crossover in the last 12 closed candles."};
    const base=Math.max(cross,last-3),sep=Math.abs(f[last]-s[last]),oldSep=Math.abs(f[base]-s[base]);
    checks.slope=long?f[last]>f[base]&&s[last]>s[base]:f[last]<f[base]&&s[last]<s[base];
    checks.separation=(long?f[last]>s[last]:f[last]<s[last])&&sep>oldSep&&a[last]!=null&&sep>=a[last]*.05;
    if(!checks.slope||!checks.separation)return{side,valid:false,checks,reason:"EMA slope or separation confirmation failed."};
    for(let p=Math.max(cross+1,last-10,20);p<last;p++){
      const top=Math.max(f[p],s[p]),bot=Math.min(f[p],s[p]),touch=c[p].l<=top&&c[p].h>=bot;
      const held=long?c[p].c>=s[p]:c[p].c<=s[p];if(!touch||!held)continue;checks.pullback=true;
      let rej=-1;for(let r=p;r<=Math.min(last-1,p+2);r++){if(long?c[r].c>f[r]&&c[r].c>c[r].o:c[r].c<f[r]&&c[r].c<c[r].o){rej=r;break;}}
      if(rej<0)continue;checks.rejection=true;
      const prior=c.slice(Math.max(0,p-5),p);if(prior.length<2)continue;
      const swing=long?Math.max(...prior.map(x=>x.h)):Math.min(...prior.map(x=>x.l));
      for(let k=rej+1;k<=last;k++){
        if(!(long?c[k].c>swing:c[k].c<swing))continue;checks.breakout=true;
        const entry=c[k].c,segment=c.slice(p,k+1),extreme=long?Math.min(...segment.map(x=>x.l)):Math.max(...segment.map(x=>x.h));
        const stop=long?extreme-(a[k]||entry*.002)*.15:extreme+(a[k]||entry*.002)*.15,risk=Math.abs(entry-stop);
        if(!Number.isFinite(risk)||risk<=0||risk>entry*.05)return{side,valid:false,checks,reason:"Stop distance failed safety validation."};
        return{side,valid:true,checks,crossIndex:cross,pullbackIndex:p,rejectionIndex:rej,breakoutIndex:k,swingLevel:swing,entry,stopLoss:stop,takeProfit:long?entry+2*risk:entry-2*risk,riskReward:2,leverageCap:5,signalCandleCloseTime:new Date(c[k].t).toISOString(),reason:"All six conditions passed on a closed candle."};
      }
    }
    if(checks.pullback===null)checks.pullback=false;
    if(checks.pullback&&checks.rejection===null)checks.rejection=false;
    if(checks.rejection&&checks.breakout===null)checks.breakout=false;
    return{side,valid:false,checks,reason:!checks.pullback?"No controlled EMA-zone pullback.":!checks.rejection?"EMA-zone rejection not confirmed.":"No close beyond the pre-pullback minor swing."};
  }
  async function analyze(symbol,interval){
    const sym=String(symbol||"BTCUSDT").toUpperCase(),iv=String(interval||"15m");
    if(!/^[A-Z0-9]{3,25}USDT$/.test(sym))throw Error("Invalid USDT-M symbol.");
    if(!INTERVALS.includes(iv))throw Error("Interval must be 5m, 15m, 1h, or 4h.");
    const res=await fetch(API+"?symbol="+encodeURIComponent(sym)+"&interval="+iv+"&limit=250",{cache:"no-store"});
    if(!res.ok)throw Error("Binance candle API HTTP "+res.status);
    const raw=await res.json();if(!Array.isArray(raw)||raw.length<40)throw Error("Insufficient candle history.");
    // Drop the currently-forming candle to prevent intrabar/repainting signals.
    const c=raw.slice(0,-1).map(k=>({t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]})).filter(x=>[x.t,x.o,x.h,x.l,x.c,x.v].every(Number.isFinite));
    const closes=c.map(x=>x.c),f=ema(closes,9),s=ema(closes,20),a=atr(c);
    const long=assess(c,f,s,a,"LONG"),short=assess(c,f,s,a,"SHORT"),setup=long.valid?long:short.valid?short:null;
    return{engine:"9/20 EMA Pullback",version:"1.0.0",symbol:sym,interval:iv,decision:setup?setup.side:"WAIT",setup,diagnostics:{long,short,lastClosedCandle:new Date(c[c.length-1].t).toISOString(),candles:c.length},safety:{readOnly:true,signalWritten:false,paperTradeCreated:false,realOrderSubmitted:false,leverageCap:5}};
  }
  root.EgoEmaPullback=Object.freeze({version:"1.0.0",analyze});
})(window);
