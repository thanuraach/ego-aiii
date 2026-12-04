import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BASE = "https://demo-fapi.binance.com";
const cors = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"content-type,x-ego-internal-secret","Access-Control-Allow-Methods":"POST,OPTIONS","Content-Type":"application/json"};
const reply = (v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:cors});
const hex=(b:ArrayBuffer)=>Array.from(new Uint8Array(b)).map(x=>x.toString(16).padStart(2,"0")).join("");
async function signature(q:string,secret:string){const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);return hex(await crypto.subtle.sign("HMAC",k,new TextEncoder().encode(q)));}
async function signed(path:string,method:"GET"|"POST",values:Record<string,string>,key:string,secret:string){
 const p=new URLSearchParams({...values,recvWindow:"5000",timestamp:String(Date.now())});const sig=await signature(p.toString(),secret);
 const r=await fetch(BASE+path+(method==="GET"?"?"+p.toString()+"&signature="+sig:""),{method,headers:{"X-MBX-APIKEY":key,...(method==="POST"?{"Content-Type":"application/x-www-form-urlencoded"}:{})},body:method==="POST"?p.toString()+"&signature="+sig:undefined,signal:AbortSignal.timeout(12000)});
 const data=await r.json().catch(()=>({}));return {ok:r.ok,status:r.status,data};
}
const n=(x:unknown)=>Number(x);
function binanceFailure(stage:string,r:any){return new Error(stage+":HTTP_"+String(r?.status??"NA")+":CODE_"+String(r?.data?.code??"NA")+":"+String(r?.data?.msg??"no Binance message"));}
async function verifyProtection(symbol:string,ids:number[],key:string,secret:string){
 const r=await signed("/fapi/v1/openAlgoOrders","GET",{symbol},key,secret);
 if(!r.ok)throw binanceFailure("OPEN_ALGO_ORDERS_VERIFY_FAILED",r);
 const rows=Array.isArray(r.data)?r.data:[];
 const active=ids.map(id=>rows.find((a:any)=>String(a.algoId)===String(id)&&String(a.algoStatus).toUpperCase()==="NEW"));
 if(active.some(x=>!x))throw new Error("PROTECTION_NOT_ACTIVE_ON_BINANCE:"+ids.filter((id,i)=>!active[i]).join(","));
 return active;
}
const floorStep=(v:number,step:number)=>Math.floor((v+1e-12)/step)*step;
const fmt=(v:number,precision:number)=>{const fixed=v.toFixed(Math.min(precision,12));return fixed.includes(".")?fixed.replace(/0+$/,"").replace(/\.$/,""):fixed;};
function validLevels(s:any){
 const e=n(s.entry),sl=n(s.stop_loss),t1=n(s.tp1),t2=n(s.tp2);
 if(![e,sl,t1,t2].every(Number.isFinite)||Math.min(e,sl,t1,t2)<=0)return false;
 return s.direction==="LONG" ? sl<e&&e<t1&&t1<=t2 : sl>e&&e>t1&&t1>=t2;
}
async function cancelStaleEntryOrders(key:string,secret:string){
 const scan=await signed("/fapi/v1/openOrders","GET",{},key,secret);
 if(!scan.ok||!Array.isArray(scan.data))throw binanceFailure("OPEN_ORDERS_STALE_SCAN_FAILED",scan);
 const results:any[]=[];
 const candidates=scan.data.filter((o:any)=>
  String(o.status).toUpperCase()==="NEW" &&
  ["LIMIT","LIMIT_MAKER"].includes(String(o.type??o.origType??"").toUpperCase()) &&
  String(o.reduceOnly).toLowerCase()!=="true" &&
  String(o.closePosition).toLowerCase()!=="true" &&
  String(o.clientOrderId??"").startsWith("EGOAI-") &&
  n(o.price)>0
 );
 for(const o of candidates){
  try{
   const pos=await signed("/fapi/v2/positionRisk","GET",{symbol:o.symbol},key,secret);
   if(!pos.ok)throw binanceFailure("STALE_ORDER_POSITION_CHECK_FAILED",pos);
   const p=Array.isArray(pos.data)?pos.data.find((x:any)=>x.symbol===o.symbol):null;
   if(Math.abs(n(p?.positionAmt??0))>0){results.push({symbol:o.symbol,order_id:o.orderId,status:"SKIPPED_POSITION_OPEN"});continue;}
   const ticker=await fetch(BASE+"/fapi/v1/ticker/price?symbol="+encodeURIComponent(o.symbol)).then(async x=>({ok:x.ok,data:await x.json()}));
   const market=n(ticker.data?.price),orderPrice=n(o.price);
   if(!ticker.ok||!Number.isFinite(market)||market<=0)throw new Error("STALE_ORDER_MARKET_PRICE_UNAVAILABLE");
   const difference=Math.abs(market-orderPrice)/orderPrice;
   if(difference<0.005){results.push({symbol:o.symbol,order_id:o.orderId,status:"WITHIN_0_5_PERCENT",difference_pct:Number((difference*100).toFixed(4))});continue;}
   const cancelled=await signed("/fapi/v1/order","DELETE",{symbol:o.symbol,orderId:String(o.orderId)},key,secret);
   if(!cancelled.ok)throw binanceFailure("STALE_ENTRY_CANCEL_FAILED",cancelled);
   const verify=await signed("/fapi/v1/openOrders","GET",{symbol:o.symbol},key,secret);
   if(!verify.ok)throw binanceFailure("STALE_ENTRY_CANCEL_VERIFY_FAILED",verify);
   const stillOpen=(Array.isArray(verify.data)?verify.data:[]).some((x:any)=>String(x.orderId)===String(o.orderId));
   results.push({symbol:o.symbol,order_id:o.orderId,status:stillOpen?"CANCEL_VERIFY_PENDING":"CANCELLED_STALE_ENTRY",difference_pct:Number((difference*100).toFixed(4))});
  }catch(e){results.push({symbol:o.symbol,order_id:o.orderId,status:"CANCEL_CHECK_ERROR",error:e instanceof Error?e.message:"UNKNOWN"});}
 }
 return results;
}
async function manageOpenTrades(db:any,key:string,secret:string){
 const {data:trades,error}=await db.from("binance_demo_auto_trades").select("id,signal_id,symbol,direction,status,qty,sl_algo_id,tp1_algo_id,tp2_algo_id,details").eq("status","OPEN").limit(100);
 if(error)throw error;
 const managed:any[]=[];
 for(const t of trades??[]){
  try{
   const pos=await signed("/fapi/v2/positionRisk","GET",{symbol:t.symbol},key,secret);
   if(!pos.ok)throw new Error("POSITION_RECONCILE_FAILED");
   const row=Array.isArray(pos.data)?pos.data.find((x:any)=>x.symbol===t.symbol):null;
   const remaining=Math.abs(n(row?.positionAmt??0));
   const cancel=async(id:number|null)=>{if(id)await signed("/fapi/v1/algoOrder","DELETE",{algoId:String(id)},key,secret);};
   if(remaining===0){
    await cancel(t.sl_algo_id);await cancel(t.tp1_algo_id);await cancel(t.tp2_algo_id);
    await db.from("binance_demo_auto_trades").update({status:"CLOSED",details:{...(t.details??{}),phase:"CLOSED_RECONCILED",closed_reconciled_at:new Date().toISOString()}}).eq("id",t.id);
    managed.push({signal_id:t.signal_id,status:"CLOSED_RECONCILED"});continue;
   }
   const openAudit=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:t.symbol},key,secret);
   if(!openAudit.ok)throw binanceFailure("OPEN_ALGO_AUDIT_FAILED",openAudit);
   const activeIds=new Set((Array.isArray(openAudit.data)?openAudit.data:[]).filter((a:any)=>String(a.algoStatus).toUpperCase()==="NEW").map((a:any)=>String(a.algoId)));
   const audit={sl:!!t.sl_algo_id&&activeIds.has(String(t.sl_algo_id)),tp1:!!t.tp1_algo_id&&activeIds.has(String(t.tp1_algo_id)),tp2:!!t.tp2_algo_id&&activeIds.has(String(t.tp2_algo_id)),checked_at:new Date().toISOString()};
   await db.from("binance_demo_auto_trades").update({details:{...(t.details??{}),protection_audit:audit,protection_verified:audit.sl&&audit.tp1&&audit.tp2}}).eq("id",t.id);
   managed.push({signal_id:t.signal_id,status:"PROTECTION_AUDIT",...audit});
   const slCheck=t.sl_algo_id?await signed("/fapi/v1/algoOrder","GET",{algoId:String(t.sl_algo_id)},key,secret):null;
   if(slCheck&&!slCheck.ok)throw new Error("SL_STATUS_CHECK_FAILED");
   if(slCheck&&["TRIGGERED","FINISHED"].includes(String(slCheck.data?.algoStatus??"").toUpperCase())){
    await cancel(t.tp1_algo_id);await cancel(t.tp2_algo_id);
    const after=await signed("/fapi/v2/positionRisk","GET",{symbol:t.symbol},key,secret);
    const ar=Array.isArray(after.data)?after.data.find((x:any)=>x.symbol===t.symbol):null;
    if(after.ok&&Math.abs(n(ar?.positionAmt??0))===0){
     await db.from("binance_demo_auto_trades").update({status:"CLOSED",details:{...(t.details??{}),phase:"SL_FILLED",closed_reconciled_at:new Date().toISOString()}}).eq("id",t.id);
     managed.push({signal_id:t.signal_id,status:"CLOSED_BY_SL"});
    }else managed.push({signal_id:t.signal_id,status:"SL_TRIGGERED_POSITION_RECHECK"});
    continue;
   }
   if(!t.tp2_algo_id&&n(t.details?.tp2)>0){
    const ex=await fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json());
    const info=(ex.symbols??[]).find((x:any)=>x.symbol===t.symbol);
    const lot=info?.filters?.find((f:any)=>f.filterType==="LOT_SIZE");
    const step=n(lot?.stepSize),minQty=n(lot?.minQty);
    const target=n(t.details?.tp2_qty_target)||floorStep(n(t.qty)*0.4,step);
    const qty2=floorStep(target,step);
    if(!step||qty2<minQty||remaining+1e-12<qty2)throw new Error("EXISTING_TP2_QTY_NOT_SAFE");
    const open=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:t.symbol},key,secret);
    if(!open.ok)throw new Error("EXISTING_TP2_ALGO_CHECK_FAILED");
    const clientId=("EGO-T2-"+t.signal_id).slice(0,36);
    const existing=(Array.isArray(open.data)?open.data:[]).find((a:any)=>a.clientAlgoId===clientId&&a.algoStatus==="NEW");
    const placed=existing?{ok:true,data:existing}:await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:t.symbol,side:t.direction==="LONG"?"SELL":"BUY",type:"TAKE_PROFIT_MARKET",triggerPrice:String(t.details.tp2),workingType:"MARK_PRICE",quantity:fmt(qty2,12),reduceOnly:"true",clientAlgoId:clientId},key,secret);
    if(!placed.ok||!placed.data?.algoId)throw new Error("EXISTING_TP2_PROTECTION_FAILED");
    await db.from("binance_demo_auto_trades").update({tp2_algo_id:n(placed.data.algoId),details:{...(t.details??{}),phase:"TP1_TP2_PENDING",tp2_qty_target:qty2,protection:{...(t.details?.protection??{}),tp2:true}}}).eq("id",t.id);
   }
   const tp1Check=t.tp1_algo_id?await signed("/fapi/v1/algoOrder","GET",{algoId:String(t.tp1_algo_id)},key,secret):null;
   if(tp1Check&&!tp1Check.ok)throw new Error("TP1_STATUS_CHECK_FAILED");
   if(tp1Check&&["TRIGGERED","FINISHED"].includes(String(tp1Check.data?.algoStatus??"").toUpperCase())){
    const actualId=n(tp1Check.data?.actualOrderId);
    if(actualId>0){
     const fillCheck=await signed("/fapi/v1/order","GET",{symbol:t.symbol,orderId:String(actualId)},key,secret);
     if(!fillCheck.ok)throw new Error("TP1_FILL_STATUS_CHECK_FAILED");
     if(fillCheck.data?.status==="FILLED"){
      const current=await signed("/fapi/v2/positionRisk","GET",{symbol:t.symbol},key,secret);
      const cr=Array.isArray(current.data)?current.data.find((x:any)=>x.symbol===t.symbol):null;
      const left=Math.abs(n(cr?.positionAmt??0));
      if(left===0){
       await cancel(t.sl_algo_id);await cancel(t.tp2_algo_id);
       await db.from("binance_demo_auto_trades").update({status:"CLOSED",details:{...(t.details??{}),phase:"TP1_CLOSED_ALL",tp1_filled:true,closed_reconciled_at:new Date().toISOString()}}).eq("id",t.id);
       managed.push({signal_id:t.signal_id,status:"CLOSED_AFTER_TP1"});continue;
      }
      if(!t.tp2_algo_id){
       const ex=await fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json());
       const info=(ex.symbols??[]).find((x:any)=>x.symbol===t.symbol);
       const lot=info?.filters?.find((f:any)=>f.filterType==="LOT_SIZE");
       const step=n(lot?.stepSize),minQty=n(lot?.minQty),qty2=floorStep(left,step);
       if(!step||qty2<minQty)throw new Error("TP2_REMAINING_QTY_BELOW_MINIMUM");
       const open=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:t.symbol},key,secret);
       if(!open.ok)throw new Error("TP2_EXISTING_ALGO_CHECK_FAILED");
       const clientId=("EGO-T2-"+t.signal_id).slice(0,36);
       const existing=(Array.isArray(open.data)?open.data:[]).find((a:any)=>a.clientAlgoId===clientId&&a.algoStatus==="NEW");
       const placed=existing?{ok:true,data:existing}:await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:t.symbol,side:t.direction==="LONG"?"SELL":"BUY",type:"TAKE_PROFIT_MARKET",triggerPrice:String(t.details.tp2),workingType:"MARK_PRICE",quantity:fmt(qty2,12),reduceOnly:"true",clientAlgoId:clientId},key,secret);
       if(!placed.ok||!placed.data?.algoId)throw new Error("TP2_PROTECTION_AFTER_TP1_FAILED");
       await db.from("binance_demo_auto_trades").update({tp2_algo_id:n(placed.data.algoId),details:{...(t.details??{}),phase:"TP2_PENDING",tp1_filled:true,tp1_actual_order_id:actualId,tp2_qty:qty2}}).eq("id",t.id);
       managed.push({signal_id:t.signal_id,status:"TP1_FILLED_TP2_ARMED"});
      }
     }
    }
   }
   if(t.tp2_algo_id){
    const tp2=await signed("/fapi/v1/algoOrder","GET",{algoId:String(t.tp2_algo_id)},key,secret);
    if(!tp2.ok)throw new Error("TP2_STATUS_CHECK_FAILED");
    if(["TRIGGERED","FINISHED"].includes(String(tp2.data?.algoStatus??"").toUpperCase())){
     const oid=n(tp2.data?.actualOrderId);
     if(oid>0){
      const fill=await signed("/fapi/v1/order","GET",{symbol:t.symbol,orderId:String(oid)},key,secret);
      if(fill.ok&&fill.data?.status==="FILLED"){
       const current=await signed("/fapi/v2/positionRisk","GET",{symbol:t.symbol},key,secret);
       const cr=Array.isArray(current.data)?current.data.find((x:any)=>x.symbol===t.symbol):null;
       if(current.ok&&Math.abs(n(cr?.positionAmt??0))===0){
        await cancel(t.sl_algo_id);
        await db.from("binance_demo_auto_trades").update({status:"CLOSED",details:{...(t.details??{}),phase:"TP2_FILLED",tp2_filled:true,closed_reconciled_at:new Date().toISOString()}}).eq("id",t.id);
        managed.push({signal_id:t.signal_id,status:"CLOSED_BY_TP2"});
       }
      }
     }
    }
   }
  }catch(e){managed.push({signal_id:t.signal_id,status:"MANAGEMENT_ERROR",error:e instanceof Error?e.message:"UNKNOWN"});}
 }
 return managed;
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return reply({ok:false,error:"POST_REQUIRED"},405);
 try{
  const url=Deno.env.get("SUPABASE_URL"),service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const apiKey=Deno.env.get("BINANCE_API_KEY"),apiSecret=Deno.env.get("BINANCE_API_SECRET");
  if(!url||!service)return reply({ok:false,error:"SUPABASE_SERVER_CONFIG_MISSING"},503);
  const db=createClient(url,service);
  const {data:expected,error:authErr}=await db.rpc("get_ego_paper_trade_secret");
  const supplied=req.headers.get("x-ego-internal-secret")??"";
  if(authErr||typeof expected!=="string"||expected.length<32||expected.length!==supplied.length)return reply({ok:false,error:"UNAUTHORIZED"},401);
  let diff=0;for(let i=0;i<expected.length;i++)diff|=expected.charCodeAt(i)^supplied.charCodeAt(i);
  if(diff!==0)return reply({ok:false,error:"UNAUTHORIZED"},401);
  const body=await req.json().catch(()=>({}));
  if(body.action==="healthcheck")return reply({ok:true,environment:"BINANCE_FUTURES_DEMO",api_key_configured:!!apiKey,api_secret_configured:!!apiSecret,internal_auth:"passed"});
  const {data:cfg,error:cfgErr}=await db.from("binance_demo_auto_config").select("*").eq("id",true).single();
  if(cfgErr||!cfg)return reply({ok:false,error:"AUTO_CONFIG_MISSING"},503);
  if(cfg.environment!=="BINANCE_FUTURES_DEMO"||n(cfg.margin_usdt)!==100||n(cfg.leverage)!==5||cfg.margin_type!=="ISOLATED"||cfg.tp1_close_pct!==60||cfg.tp2_close_pct!==40)return reply({ok:false,error:"UNSAFE_CONFIG"},409);
  const {data:candidates,error:sigErr}=await db.from("math_signals").select("id,symbol,direction,entry,stop_loss,tp1,tp2,source_candle_time,expires_at,created_at,risk_reward,disagreement").in("direction",["LONG","SHORT"]).gt("expires_at",new Date().toISOString()).order("created_at",{ascending:true}).limit(500);
  if(sigErr)throw sigErr;
  const candidateIds=(candidates??[]).map((s:any)=>s.id);
  const {data:processed,error:processedErr}=candidateIds.length?await db.from("binance_demo_auto_trades").select("signal_id").in("signal_id",candidateIds):{data:[],error:null};
  if(processedErr)throw processedErr;
  const already=new Set((processed??[]).map((x:any)=>String(x.signal_id)));
  const eligible=(candidates??[]).filter((s:any)=>!already.has(String(s.id))&&validLevels(s)&&n(s.risk_reward)>=1.5&&s.disagreement!==true);
  if(body.action==="dry_run"||cfg.enabled!==true)return reply({ok:true,environment:"BINANCE_FUTURES_DEMO",enabled:cfg.enabled,mode:"DRY_RUN_ONLY",eligible_count:eligible.length,signals:eligible.slice(0,10).map((s:any)=>({signal_id:s.id,symbol:s.symbol,direction:s.direction,expires_at:s.expires_at})),orders_placed:0});
  if(body.action!=="process")return reply({ok:false,error:"ACTION_MUST_BE_PROCESS_OR_DRY_RUN"},400);
  if(!apiKey||!apiSecret)return reply({ok:false,error:"BINANCE_DEMO_SECRETS_MISSING"},503);
  const management=await manageOpenTrades(db,apiKey,apiSecret);
  const staleEntryOrderAudit=await cancelStaleEntryOrders(apiKey,apiSecret);
  const liveAccount=await signed("/fapi/v2/account","GET",{},apiKey,apiSecret);
  if(!liveAccount.ok||!Array.isArray(liveAccount.data?.positions))return reply({ok:false,error:"DEMO_ACCOUNT_CHECK_FAILED"},503);
  // No global open-position cap: process every eligible, unprocessed signal.
  // Per-symbol position/order checks and protected-entry verification remain enforced below.
  const results:any[]=[];
  for(const s of eligible){
   if(!/^[A-Z0-9]{3,20}USDT$/.test(s.symbol))continue;
   const {data:claim,error:claimErr}=await db.from("binance_demo_auto_trades").insert({signal_id:s.id,symbol:s.symbol,direction:s.direction,status:"PROCESSING",margin_usdt:100,leverage:5,details:{source:"math_signals",signal_created_at:s.created_at}}).select("id").single();
   if(claimErr){if(claimErr.code==="23505")continue;throw claimErr;}
   let entryPlaced=false;const algoIds:number[]=[];
   try{
    const mode=await signed("/fapi/v1/positionSide/dual","GET",{},apiKey,apiSecret);
    if(!mode.ok||mode.data?.dualSidePosition===true)throw new Error("ONE_WAY_POSITION_MODE_REQUIRED");
    const account=await signed("/fapi/v2/account","GET",{},apiKey,apiSecret);
    if(!account.ok||account.data?.canTrade!==true)throw new Error("DEMO_ACCOUNT_NOT_TRADEABLE");
    const existing=(account.data.positions??[]).find((p:any)=>p.symbol===s.symbol&&Math.abs(n(p.positionAmt))>0);
    if(existing)throw new Error("SYMBOL_POSITION_ALREADY_OPEN");
    const open=await signed("/fapi/v1/openOrders","GET",{symbol:s.symbol},apiKey,apiSecret);
    if(!open.ok||Array.isArray(open.data)&&open.data.length)throw new Error("SYMBOL_OPEN_ORDERS_EXIST_OR_CHECK_FAILED");
    const algoOpen=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:s.symbol},apiKey,apiSecret);
    if(!algoOpen.ok||Array.isArray(algoOpen.data)&&algoOpen.data.length)throw new Error("SYMBOL_OPEN_ALGO_ORDERS_EXIST_OR_CHECK_FAILED");
    const [ex,priceRes]=await Promise.all([fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json()),fetch(BASE+"/fapi/v1/ticker/price?symbol="+s.symbol).then(r=>r.json())]);
    const info=(ex.symbols??[]).find((x:any)=>x.symbol===s.symbol&&x.status==="TRADING");
    if(!info)throw new Error("SYMBOL_NOT_TRADING");
    const lot=info.filters.find((f:any)=>f.filterType==="LOT_SIZE"),priceFilter=info.filters.find((f:any)=>f.filterType==="PRICE_FILTER"),notional=info.filters.find((f:any)=>f.filterType==="MIN_NOTIONAL"||f.filterType==="NOTIONAL");
    const marketPrice=n(priceRes.price),entrySignal=n(s.entry),step=n(lot?.stepSize),tick=n(priceFilter?.tickSize),minQty=n(lot?.minQty),minNotional=n(notional?.notional??notional?.minNotional??0);
    if(![marketPrice,step,tick,minQty].every(x=>Number.isFinite(x)&&x>0))throw new Error("INVALID_EXCHANGE_FILTERS_OR_PRICE");
    if(Math.abs(marketPrice-entrySignal)/entrySignal>0.005)throw new Error("MARKET_MOVED_OVER_0_5_PERCENT_FROM_SIGNAL_ENTRY");
    const qty=floorStep((100*5)/marketPrice,step),tp1Qty=floorStep(qty*0.6,step),tp2Qty=Number((qty-tp1Qty).toFixed(12));
    if(qty<minQty||qty*marketPrice<minNotional||tp1Qty<minQty||tp2Qty<minQty)throw new Error("QTY_OR_PARTIAL_TP_BELOW_EXCHANGE_MINIMUM");
    const roundPrice=(v:number)=>Number((Math.round(v/tick)*tick).toFixed(12));
    const sl=roundPrice(n(s.stop_loss)),tp1=roundPrice(n(s.tp1)),tp2=roundPrice(n(s.tp2));
    if(s.direction==="LONG"?(sl>=marketPrice||tp1<=marketPrice||tp2<tp1):(sl<=marketPrice||tp1>=marketPrice||tp2>tp1))throw new Error("PRICE_ALREADY_PASSED_PROTECTIVE_LEVEL");
    const margin=await signed("/fapi/v1/marginType","POST",{symbol:s.symbol,marginType:"ISOLATED"},apiKey,apiSecret);
    if(!margin.ok&&n(margin.data?.code)!==-4046)throw new Error("ISOLATED_MARGIN_SETUP_FAILED");
    const lev=await signed("/fapi/v1/leverage","POST",{symbol:s.symbol,leverage:"5"},apiKey,apiSecret);
    if(!lev.ok)throw new Error("SET_5X_LEVERAGE_FAILED");
    const side=s.direction==="LONG"?"BUY":"SELL",exitSide=side==="BUY"?"SELL":"BUY";
    const order=await signed("/fapi/v1/order","POST",{symbol:s.symbol,side,type:"MARKET",quantity:fmt(qty,12),newOrderRespType:"RESULT",newClientOrderId:("EGOAI-"+s.id).slice(0,36)},apiKey,apiSecret);
    if(!order.ok||!order.data?.orderId)throw new Error("ENTRY_ORDER_FAILED:"+String(order.data?.msg??order.status));
    entryPlaced=true;
    const fill=n(order.data.avgPrice)||marketPrice,executed=n(order.data.executedQty)||qty;
    const actualTp1Qty=floorStep(executed*0.6,step),actualTp2Qty=Number((executed-actualTp1Qty).toFixed(12));
    if(actualTp1Qty<minQty||actualTp2Qty<minQty)throw new Error("FILLED_QTY_TOO_SMALL_FOR_60_40_TP");
    const slOrder=await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:s.symbol,side:exitSide,type:"STOP_MARKET",triggerPrice:String(sl),workingType:"MARK_PRICE",closePosition:"true",clientAlgoId:("EGO-SL-"+s.id).slice(0,36)},apiKey,apiSecret);
    if(!slOrder.ok||!slOrder.data?.algoId)throw binanceFailure("STOP_LOSS_PROTECTION_FAILED",slOrder);
    if(String(slOrder.data?.algoStatus??"").toUpperCase()!=="NEW")throw new Error("STOP_LOSS_NOT_ACTIVE:"+String(slOrder.data?.algoStatus??"UNKNOWN"));
    algoIds.push(n(slOrder.data.algoId));
    const t1Order=await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:s.symbol,side:exitSide,type:"TAKE_PROFIT_MARKET",triggerPrice:String(tp1),workingType:"MARK_PRICE",quantity:fmt(actualTp1Qty,12),reduceOnly:"true",clientAlgoId:("EGO-T1-"+s.id).slice(0,36)},apiKey,apiSecret);
    if(!t1Order.ok||!t1Order.data?.algoId)throw binanceFailure("TP1_PROTECTION_FAILED",t1Order);
    if(String(t1Order.data?.algoStatus??"").toUpperCase()!=="NEW")throw new Error("TP1_NOT_ACTIVE:"+String(t1Order.data?.algoStatus??"UNKNOWN"));
    algoIds.push(n(t1Order.data.algoId));
    const t2Order=await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:s.symbol,side:exitSide,type:"TAKE_PROFIT_MARKET",triggerPrice:String(tp2),workingType:"MARK_PRICE",quantity:fmt(actualTp2Qty,12),reduceOnly:"true",clientAlgoId:("EGO-T2-"+s.id).slice(0,36)},apiKey,apiSecret);
    if(!t2Order.ok||!t2Order.data?.algoId)throw binanceFailure("TP2_PROTECTION_FAILED",t2Order);
    if(String(t2Order.data?.algoStatus??"").toUpperCase()!=="NEW")throw new Error("TP2_NOT_ACTIVE:"+String(t2Order.data?.algoStatus??"UNKNOWN"));
    algoIds.push(n(t2Order.data.algoId));
    const verified=await verifyProtection(s.symbol,algoIds,apiKey,apiSecret);
    await db.from("binance_demo_auto_trades").update({status:"OPEN",qty:executed,fill_price:fill,entry_order_id:order.data.orderId,sl_algo_id:algoIds[0],tp1_algo_id:algoIds[1],tp2_algo_id:algoIds[2],details:{phase:"TP1_TP2_PENDING",fill_price:fill,executed_qty:executed,requested_qty:qty,tp1_qty:actualTp1Qty,tp2_qty_target:actualTp2Qty,sl,tp1,tp2,environment:"BINANCE_FUTURES_DEMO",protection:{sl:true,tp1:true,tp2:true},protection_verified:true,protection_verified_at:new Date().toISOString(),verified_algo_ids:verified.map((a:any)=>n(a.algoId))}}).eq("id",claim.id);
    results.push({signal_id:s.id,symbol:s.symbol,status:"OPEN_TP1_TP2_PENDING"});
   }catch(e){
    let emergency:any=null;
    if(entryPlaced){
     for(const id of algoIds.slice(1))await signed("/fapi/v1/algoOrder","DELETE",{algoId:String(id)},apiKey,apiSecret);
     const pos=await signed("/fapi/v2/positionRisk","GET",{symbol:s.symbol},apiKey,apiSecret);
     const pRow=Array.isArray(pos.data)?pos.data.find((x:any)=>x.symbol===s.symbol):null;
     const remaining=Math.abs(n(pRow?.positionAmt??0));
     if(pos.ok&&remaining>0){
      const ex2=await fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json());
      const inf2=(ex2.symbols??[]).find((x:any)=>x.symbol===s.symbol);
      const st2=n(inf2?.filters?.find((f:any)=>f.filterType==="LOT_SIZE")?.stepSize);
      const closeQty=st2>0?floorStep(remaining,st2):0;
      if(closeQty>0){
       emergency=await signed("/fapi/v1/order","POST",{symbol:s.symbol,side:s.direction==="LONG"?"SELL":"BUY",type:"MARKET",quantity:fmt(closeQty,12),reduceOnly:"true"},apiKey,apiSecret);
       const verify=await signed("/fapi/v2/positionRisk","GET",{symbol:s.symbol},apiKey,apiSecret);
       const after=Array.isArray(verify.data)?verify.data.find((x:any)=>x.symbol===s.symbol):null;
       if(verify.ok&&Math.abs(n(after?.positionAmt??0))===0&&algoIds[0])await signed("/fapi/v1/algoOrder","DELETE",{algoId:String(algoIds[0])},apiKey,apiSecret);
      }
     }
    }
    const message=e instanceof Error?e.message:"UNKNOWN_ERROR";
    await db.from("binance_demo_auto_trades").update({status:entryPlaced?"EMERGENCY_CLOSE_REQUIRED":"FAILED",error:message,details:{failure_stage:message,protection_verified:false,emergency_close_attempted:entryPlaced,emergency_close_ok:emergency?.ok??null}}).eq("id",claim.id);
    results.push({signal_id:s.id,symbol:s.symbol,status:entryPlaced?"EMERGENCY_CLOSE_REQUIRED":"FAILED",error:message});
    if(entryPlaced)break;
   }
  }
  return reply({ok:true,environment:"BINANCE_FUTURES_DEMO",management,stale_entry_order_audit:staleEntryOrderAudit,processed:results.length,results,orders_placed:results.filter(x=>String(x.status).startsWith("OPEN")).length});
 }catch(e){return reply({ok:false,error:e instanceof Error?e.message:"INTERNAL_ERROR"},500);}
});