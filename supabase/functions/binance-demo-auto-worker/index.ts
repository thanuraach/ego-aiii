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
   // Repair missing/inactive TP algo orders for a still-open position. Never duplicate an active order.
   const stepInfo=await fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json());
   const symbolInfo=(stepInfo.symbols??[]).find((x:any)=>x.symbol===t.symbol);
   const lotFilter=symbolInfo?.filters?.find((f:any)=>f.filterType==="LOT_SIZE");
   const step=n(lotFilter?.stepSize),minQty=n(lotFilter?.minQty);
   if(!step||!minQty)throw new Error("TP_REPAIR_EXCHANGE_FILTERS_UNAVAILABLE");
   const tpRows=Array.isArray(openAudit.data)?openAudit.data:[];
   const client1=("EGO-T1-"+t.signal_id).slice(0,36),client2=("EGO-T2-"+t.signal_id).slice(0,36);
   const findActive=(id:any,client:string)=>tpRows.find((a:any)=>String(a.algoStatus).toUpperCase()==="NEW"&&((id&&String(a.algoId)===String(id))||a.clientAlgoId===client));
   const oldStatus=async(id:any)=>id?await signed("/fapi/v1/algoOrder","GET",{algoId:String(id)},key,secret):null;
   const alreadyFilled=async(id:any)=>{const st=await oldStatus(id);if(!st?.ok)return false;const state=String(st.data?.algoStatus??"").toUpperCase();if(!["TRIGGERED","FINISHED"].includes(state))return false;const oid=n(st.data?.actualOrderId);if(!oid)return false;const fill=await signed("/fapi/v1/order","GET",{symbol:t.symbol,orderId:String(oid)},key,secret);return fill.ok&&fill.data?.status==="FILLED";};
   const createTp=async(which:"tp1"|"tp2",qty:number,client:string)=>{
    const price=n(t.details?.[which]);
    const q=floorStep(qty,step);
    if(!price||q<minQty||q>remaining+1e-10)throw new Error(which.toUpperCase()+"_REPAIR_QTY_OR_PRICE_INVALID");
    const side=t.direction==="LONG"?"SELL":"BUY";
    const placed=await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:t.symbol,side,type:"TAKE_PROFIT_MARKET",triggerPrice:String(price),workingType:"MARK_PRICE",quantity:fmt(q,12),reduceOnly:"true",clientAlgoId:client},key,secret);
    if(!placed.ok||!placed.data?.algoId||String(placed.data?.algoStatus??"").toUpperCase()!=="NEW")throw binanceFailure(which.toUpperCase()+"_REPAIR_FAILED",placed);
    return n(placed.data.algoId);
   };
   let tp1Active=findActive(t.tp1_algo_id,client1),tp2Active=findActive(t.tp2_algo_id,client2);
   let tp1Id=tp1Active?n(tp1Active.algoId):n(t.tp1_algo_id),tp2Id=tp2Active?n(tp2Active.algoId):n(t.tp2_algo_id);
   const tp1Done= !tp1Active && await alreadyFilled(t.tp1_algo_id);
   const tp2Done= !tp2Active && await alreadyFilled(t.tp2_algo_id);
   if(!tp1Active&&!tp1Done){
    const q=n(t.details?.tp1_qty)||floorStep(n(t.qty)*0.75,step);
    tp1Id=await createTp("tp1",q,client1);
   }
   if(!tp2Active&&!tp2Done){
    const q=n(t.details?.tp2_qty_target)||floorStep(n(t.qty)-floorStep(n(t.qty)*0.75,step),step);
    tp2Id=await createTp("tp2",q,client2);
   }
   if(tp1Id!==n(t.tp1_algo_id)||tp2Id!==n(t.tp2_algo_id)){
    const {error:updateErr}=await db.from("binance_demo_auto_trades").update({tp1_algo_id:tp1Id||null,tp2_algo_id:tp2Id||null}).eq("id",t.id);
    if(updateErr)throw updateErr;
    t.tp1_algo_id=tp1Id||null;t.tp2_algo_id=tp2Id||null;
   }
   const finalAudit=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:t.symbol},key,secret);
   if(!finalAudit.ok)throw binanceFailure("POST_REPAIR_ALGO_VERIFY_FAILED",finalAudit);
   const finalRows=Array.isArray(finalAudit.data)?finalAudit.data:[];
   const verified={sl:!!t.sl_algo_id&&finalRows.some((a:any)=>String(a.algoId)===String(t.sl_algo_id)&&String(a.algoStatus).toUpperCase()==="NEW"),tp1:tp1Done||finalRows.some((a:any)=>String(a.algoId)===String(t.tp1_algo_id)&&String(a.algoStatus).toUpperCase()==="NEW"),tp2:tp2Done||finalRows.some((a:any)=>String(a.algoId)===String(t.tp2_algo_id)&&String(a.algoStatus).toUpperCase()==="NEW"),checked_at:new Date().toISOString()};
   await db.from("binance_demo_auto_trades").update({details:{...(t.details??{}),protection_audit:verified,protection_verified:verified.sl&&verified.tp1&&verified.tp2,protection_repair_checked_at:verified.checked_at}}).eq("id",t.id);
   managed.push({signal_id:t.signal_id,status:"PROTECTION_REPAIR_AUDIT",...verified});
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
    const target=n(t.details?.tp2_qty_target)||floorStep(n(t.qty)*0.25,step);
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
      // After TP1 fills, move the protective stop to the actual position entry (break-even).
      // Place and verify the new stop BEFORE canceling the old stop, so protection is never intentionally absent.
      const beEntry=n(cr?.entryPrice)||n(t.fill_price)||n(t.details?.fill_price);
      if(beEntry>0){
       const beClient=("EGO-BE-"+t.signal_id).slice(0,36);
       const beOpen=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:t.symbol},key,secret);
       if(!beOpen.ok)throw binanceFailure("BREAK_EVEN_EXISTING_ORDER_CHECK_FAILED",beOpen);
       let beOrder=(Array.isArray(beOpen.data)?beOpen.data:[]).find((a:any)=>a.clientAlgoId===beClient&&String(a.algoStatus).toUpperCase()==="NEW");
       if(!beOrder){
        const beEx=await fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json());
        const beInfo=(beEx.symbols??[]).find((x:any)=>x.symbol===t.symbol);
        const beTick=n(beInfo?.filters?.find((f:any)=>f.filterType==="PRICE_FILTER")?.tickSize);
        if(!beTick)throw new Error("BREAK_EVEN_TICK_SIZE_UNAVAILABLE");
        const beTrigger=Number((Math.round(beEntry/beTick)*beTick).toFixed(12));
        const placedBe=await signed("/fapi/v1/algoOrder","POST",{algoType:"CONDITIONAL",symbol:t.symbol,side:t.direction==="LONG"?"SELL":"BUY",type:"STOP_MARKET",triggerPrice:String(beTrigger),workingType:"MARK_PRICE",closePosition:"true",clientAlgoId:beClient},key,secret);
        if(!placedBe.ok||!placedBe.data?.algoId||String(placedBe.data?.algoStatus??"").toUpperCase()!=="NEW")throw binanceFailure("BREAK_EVEN_STOP_PLACEMENT_FAILED",placedBe);
        beOrder=placedBe.data;
       }
       const newSlId=n(beOrder.algoId);
       if(!newSlId)throw new Error("BREAK_EVEN_STOP_ID_MISSING");
       if(t.sl_algo_id&&String(t.sl_algo_id)!==String(newSlId))await cancel(t.sl_algo_id);
       const {error:beUpdateErr}=await db.from("binance_demo_auto_trades").update({sl_algo_id:newSlId,details:{...(t.details??{}),break_even_activated:true,break_even_price:beEntry,break_even_algo_id:newSlId,break_even_activated_at:new Date().toISOString()}}).eq("id",t.id);
       if(beUpdateErr)throw beUpdateErr;
       t.sl_algo_id=newSlId;
       managed.push({signal_id:t.signal_id,status:"TP1_FILLED_STOP_MOVED_TO_BREAK_EVEN",break_even_price:beEntry});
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


async function cancelStaleEntryAlgos(db:any,key:string,secret:string){
 const audit:any[]=[];
 const listed=await signed('/fapi/v1/openAlgoOrders','GET',{},key,secret);
 if(!listed.ok)throw binanceFailure('ENTRY_ALGO_LIST_FAILED',listed);
 const rows=Array.isArray(listed.data)?listed.data:[];
 for(const a of rows){
  const client=String(a.clientAlgoId??'');
  if(!client.startsWith('EGO-ENTRY-')||String(a.algoStatus).toUpperCase()!=='NEW')continue;
  const symbol=String(a.symbol??'');
  const signalId=client.slice('EGO-ENTRY-'.length);
  if(!/^[A-Z0-9]{3,20}USDT$/.test(symbol)||!signalId){audit.push({symbol,clientAlgoId:client,status:'REVIEW_REQUIRED_INVALID_ENTRY_ID'});continue;}
  if(a.reduceOnly===true||a.closePosition===true||String(a.reduceOnly).toLowerCase()==='true'||String(a.closePosition).toLowerCase()==='true'){
   audit.push({symbol,clientAlgoId:client,status:'SKIPPED_PROTECTIVE_FLAGS'});continue;
  }
  const {data:signal,error}=await db.from('math_signals').select('id,symbol,entry').eq('id',signalId).maybeSingle();
  if(error||!signal||signal.symbol!==symbol||!Number.isFinite(n(signal.entry))||n(signal.entry)<=0){
   audit.push({symbol,clientAlgoId:client,status:'REVIEW_REQUIRED_SIGNAL_NOT_VERIFIED'});continue;
  }
  const mark=await signed('/fapi/v1/premiumIndex','GET',{symbol},key,secret);
  if(!mark.ok||!Number.isFinite(n(mark.data?.markPrice))||n(mark.data.markPrice)<=0){
   audit.push({symbol,clientAlgoId:client,status:'MARK_PRICE_CHECK_FAILED'});continue;
  }
  const deviation=Math.abs(n(mark.data.markPrice)-n(signal.entry))/n(signal.entry);
  if(deviation<0.005){audit.push({symbol,clientAlgoId:client,status:'ENTRY_WITHIN_0_5_PERCENT',deviation_pct:Number((deviation*100).toFixed(4))});continue;}
  const check=await signed('/fapi/v1/algoOrder','GET',{algoId:String(a.algoId)},key,secret);
  if(!check.ok||String(check.data?.algoStatus).toUpperCase()!=='NEW'||String(check.data?.clientAlgoId??'')!==client){
   audit.push({symbol,clientAlgoId:client,status:'CANCEL_SKIPPED_ORDER_CHANGED'});continue;
  }
  const position=await signed('/fapi/v2/positionRisk','GET',{symbol},key,secret);
  const positionRow=Array.isArray(position.data)?position.data.find((x:any)=>x.symbol===symbol):null;
  if(!position.ok||!positionRow||Math.abs(n(positionRow.positionAmt??0))>0){
   audit.push({symbol,clientAlgoId:client,status:'CANCEL_SKIPPED_POSITION_NOT_CONFIRMED_FLAT'});continue;
  }
  const cancel=await signed('/fapi/v1/algoOrder','DELETE',{algoId:String(a.algoId)},key,secret);
  if(!cancel.ok){audit.push({symbol,clientAlgoId:client,status:'CANCEL_FAILED',error:String(cancel.data?.msg??cancel.status)});continue;}
  audit.push({symbol,clientAlgoId:client,status:'CANCELLED_STALE_ENTRY',deviation_pct:Number((deviation*100).toFixed(4)),mark_price:n(mark.data.markPrice),signal_entry:n(signal.entry)});
 }
 return audit;
}

async function syncClosedTradePnl(db:any,key:string,secret:string){
 const {data:rows,error}=await db.from("binance_demo_auto_trades")
  .select("id,signal_id,symbol,direction,qty,entry_order_id,created_at,updated_at,details")
  .eq("status","CLOSED").order("updated_at",{ascending:false}).limit(100);
 if(error)throw error;
 const results:any[]=[];
 for(const t of rows??[]){
  if(t.details?.pnl_sync_status==="SYNCED"&&t.details?.net_realized_pnl!=null)continue;
  try{
   const start=Date.parse(t.created_at)-10000;
   const closedAt=Date.parse(t.details?.closed_reconciled_at??t.updated_at);
   const end=closedAt+120000;
   if(!Number.isFinite(start)||!Number.isFinite(end)||end<start)throw new Error("INVALID_TRADE_TIME_WINDOW");
   const fills=await signed("/fapi/v1/userTrades","GET",{symbol:t.symbol,startTime:String(start),endTime:String(end),limit:"1000"},key,secret);
   if(!fills.ok||!Array.isArray(fills.data))throw binanceFailure("BINANCE_USER_TRADES_PNL_SYNC_FAILED",fills);
   const exitSide=t.direction==="LONG"?"SELL":"BUY";
   const exits=fills.data.filter((x:any)=>String(x.side).toUpperCase()===exitSide&&String(x.orderId)!==String(t.entry_order_id)&&n(x.qty)>0);
   const exitQty=exits.reduce((s:number,x:any)=>s+n(x.qty),0);
   const targetQty=n(t.qty);
   if(!exits.length||!targetQty||exitQty<targetQty*0.98){
    results.push({signal_id:t.signal_id,symbol:t.symbol,status:"PENDING_EXIT_FILL_DATA",exit_qty:exitQty,target_qty:targetQty});
    continue;
   }
   const exitOrderIds=new Set(exits.map((x:any)=>String(x.orderId)));
   const matchedFills=fills.data.filter((x:any)=>String(x.orderId)===String(t.entry_order_id)||exitOrderIds.has(String(x.orderId)));
   const feeAssets=new Set(matchedFills.filter((x:any)=>n(x.commission)>0).map((x:any)=>String(x.commissionAsset??"").toUpperCase()));
   if([...feeAssets].some((asset:string)=>asset!=="USDT")){
    results.push({signal_id:t.signal_id,symbol:t.symbol,status:"PENDING_NON_USDT_COMMISSION_ASSET",fee_assets:[...feeAssets]});
    continue;
   }
   const gross=exits.reduce((s:number,x:any)=>s+n(x.realizedPnl),0);
   const commission=matchedFills.reduce((s:number,x:any)=>s+n(x.commission),0);
   const net=gross-commission;
   const details={...(t.details??{}),realized_pnl:Number(gross.toFixed(8)),commission_usdt:Number(commission.toFixed(8)),net_realized_pnl:Number(net.toFixed(8)),pnl_source:"BINANCE_DEMO_USER_TRADES",pnl_synced_at:new Date().toISOString(),pnl_sync_status:"SYNCED",pnl_exit_fill_count:exits.length,pnl_exit_qty:Number(exitQty.toFixed(12)),pnl_entry_and_exit_fill_count:fills.data.length};
   const {error:updateError}=await db.from("binance_demo_auto_trades").update({details}).eq("id",t.id);
   if(updateError)throw updateError;
   results.push({signal_id:t.signal_id,symbol:t.symbol,status:"SYNCED",realized_pnl:details.realized_pnl,commission_usdt:details.commission_usdt,net_realized_pnl:details.net_realized_pnl});
  }catch(e){results.push({signal_id:t.signal_id,symbol:t.symbol,status:"SYNC_ERROR",error:e instanceof Error?e.message:"UNKNOWN"});}
 }
 return results;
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
  if(cfg.environment!=="BINANCE_FUTURES_DEMO"||n(cfg.margin_usdt)!==100||n(cfg.leverage)!==5||cfg.margin_type!=="ISOLATED"||cfg.tp1_close_pct!==75||cfg.tp2_close_pct!==25)return reply({ok:false,error:"UNSAFE_CONFIG"},409);
  const {data:candidates,error:sigErr}=await db.from("math_signals").select("id,symbol,direction,entry,stop_loss,tp1,tp2,source_candle_time,expires_at,created_at,risk_reward,disagreement").in("direction",["LONG","SHORT"]).gt("expires_at",new Date().toISOString()).order("created_at",{ascending:true}).limit(500);
  if(sigErr)throw sigErr;
  const candidateIds=(candidates??[]).map((s:any)=>s.id);
  const {data:processed,error:processedErr}=candidateIds.length?await db.from("binance_demo_auto_trades").select("signal_id").in("signal_id",candidateIds):{data:[],error:null};
  if(processedErr)throw processedErr;
  const already=new Set((processed??[]).map((x:any)=>String(x.signal_id)));
  const eligible=(candidates??[]).filter((s:any)=>!already.has(String(s.id))&&validLevels(s)&&n(s.risk_reward)>=1.5&&s.disagreement!==true);
  if(body.action==="dry_run"||cfg.enabled!==true)return reply({ok:true,environment:"BINANCE_FUTURES_DEMO",enabled:cfg.enabled,mode:"DRY_RUN_ONLY",eligible_count:eligible.length,signals:eligible.slice(0,10).map((s:any)=>({signal_id:s.id,symbol:s.symbol,direction:s.direction,expires_at:s.expires_at})),orders_placed:0});
  if(body.action!=="process"&&body.action!=="sync_pnl")return reply({ok:false,error:"ACTION_MUST_BE_PROCESS_OR_DRY_RUN"},400);
  if(!apiKey||!apiSecret)return reply({ok:false,error:"BINANCE_DEMO_SECRETS_MISSING"},503);
  if(body.action==="sync_pnl"){const pnlSync=await syncClosedTradePnl(db,apiKey,apiSecret);return reply({ok:true,environment:"BINANCE_FUTURES_DEMO",pnl_sync:pnlSync,orders_placed:0});}
  const staleEntryAudit=await cancelStaleEntryAlgos(db,apiKey,apiSecret);
  const management=await manageOpenTrades(db,apiKey,apiSecret);
  const pnlSync=await syncClosedTradePnl(db,apiKey,apiSecret);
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
    if(!open.ok)throw binanceFailure("OPEN_ORDERS_CHECK_FAILED",open);if(Array.isArray(open.data)&&open.data.length)throw new Error("SYMBOL_OPEN_ORDERS_EXIST");
    const algoOpen=await signed("/fapi/v1/openAlgoOrders","GET",{symbol:s.symbol},apiKey,apiSecret);
    if(!algoOpen.ok)throw binanceFailure("OPEN_ALGO_ORDERS_CHECK_FAILED",algoOpen);if(Array.isArray(algoOpen.data)&&algoOpen.data.length)throw new Error("SYMBOL_OPEN_ALGO_ORDERS_EXIST");
    const [ex,priceRes]=await Promise.all([fetch(BASE+"/fapi/v1/exchangeInfo").then(r=>r.json()),fetch(BASE+"/fapi/v1/ticker/price?symbol="+s.symbol).then(r=>r.json())]);
    const info=(ex.symbols??[]).find((x:any)=>x.symbol===s.symbol&&x.status==="TRADING");
    if(!info)throw new Error("SYMBOL_NOT_TRADING");
    const lot=info.filters.find((f:any)=>f.filterType==="LOT_SIZE"),priceFilter=info.filters.find((f:any)=>f.filterType==="PRICE_FILTER"),notional=info.filters.find((f:any)=>f.filterType==="MIN_NOTIONAL"||f.filterType==="NOTIONAL");
    const marketPrice=n(priceRes.price),entrySignal=n(s.entry),step=n(lot?.stepSize),tick=n(priceFilter?.tickSize),minQty=n(lot?.minQty),minNotional=n(notional?.notional??notional?.minNotional??0);
    if(![marketPrice,step,tick,minQty].every(x=>Number.isFinite(x)&&x>0))throw new Error("INVALID_EXCHANGE_FILTERS_OR_PRICE");
    const qty=floorStep((100*5)/marketPrice,step),tp1Qty=floorStep(qty*0.75,step),tp2Qty=Number((qty-tp1Qty).toFixed(12));
    if(qty<minQty||qty*marketPrice<minNotional||tp1Qty<minQty||tp2Qty<minQty)throw new Error("QTY_OR_PARTIAL_TP_BELOW_EXCHANGE_MINIMUM");
    const roundPrice=(v:number)=>Number((Math.round(v/tick)*tick).toFixed(12));
    const sl=roundPrice(n(s.stop_loss));
    if(s.direction==="LONG"?sl>=marketPrice:sl<=marketPrice)throw new Error("STOP_LOSS_ALREADY_PASSED");
    const margin=await signed("/fapi/v1/marginType","POST",{symbol:s.symbol,marginType:"ISOLATED"},apiKey,apiSecret);
    if(!margin.ok&&n(margin.data?.code)!==-4046)throw new Error("ISOLATED_MARGIN_SETUP_FAILED");
    const lev=await signed("/fapi/v1/leverage","POST",{symbol:s.symbol,leverage:"5"},apiKey,apiSecret);
    if(!lev.ok)throw new Error("SET_5X_LEVERAGE_FAILED");
    const side=s.direction==="LONG"?"BUY":"SELL",exitSide=side==="BUY"?"SELL":"BUY";
    const order=await signed("/fapi/v1/order","POST",{symbol:s.symbol,side,type:"MARKET",quantity:fmt(qty,12),newOrderRespType:"RESULT",newClientOrderId:("EGOAI-"+s.id).slice(0,36)},apiKey,apiSecret);
    if(!order.ok||!order.data?.orderId)throw new Error("ENTRY_ORDER_FAILED:"+String(order.data?.msg??order.status));
    entryPlaced=true;
    const fill=n(order.data.avgPrice)||marketPrice,executed=n(order.data.executedQty)||qty;
    if(executed<=0)throw new Error("MARKET_ENTRY_HAS_NO_EXECUTED_QTY");
    // MARKET orders execute immediately; the 0.5% signal deviation is recorded AFTER fill.
    // Never cancel or auto-close a filled position because of this deviation audit.
    const entryDeviation=Math.abs(fill-entrySignal)/entrySignal;
    const entryDeviationPct=Number((entryDeviation*100).toFixed(4));
    // Adaptive signal targets are retained, but TP2 is hard-capped at +20% gross isolated-margin ROI.
    // With the worker fixed at 5x leverage, that is a maximum 4% favourable underlying-price move.
    const maxMove=0.20/5;
    const rawTp1=n(s.tp1),rawTp2=n(s.tp2);
    const capRaw=s.direction==="LONG"?fill*(1+maxMove):fill*(1-maxMove);
    const capTp2=s.direction==="LONG"?Math.floor(capRaw/tick+1e-10)*tick:Math.ceil(capRaw/tick-1e-10)*tick;
    let tp2=s.direction==="LONG"?Math.min(rawTp2,capTp2):Math.max(rawTp2,capTp2);
    let tp1=rawTp1;
    if(s.direction==="LONG"?(tp1>=tp2):(tp1<=tp2))tp1=fill+(tp2-fill)*0.5;
    tp1=roundPrice(tp1);tp2=roundPrice(tp2);
    if(s.direction==="LONG"?(tp1<=fill||tp2<=tp1||tp2>capTp2):(tp1>=fill||tp2>=tp1||tp2<capTp2))throw new Error("ADAPTIVE_TP_LEVELS_INVALID_OR_OVER_20_PERCENT_ROI_CAP");
    const actualTp1Qty=floorStep(executed*0.75,step),actualTp2Qty=Number((executed-actualTp1Qty).toFixed(12));
    if(actualTp1Qty<minQty||actualTp2Qty<minQty)throw new Error("FILLED_QTY_TOO_SMALL_FOR_75_25_TP");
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
    await db.from("binance_demo_auto_trades").update({status:"OPEN",qty:executed,fill_price:fill,entry_order_id:order.data.orderId,sl_algo_id:algoIds[0],tp1_algo_id:algoIds[1],tp2_algo_id:algoIds[2],details:{phase:"TP1_TP2_PENDING",fill_price:fill,executed_qty:executed,requested_qty:qty,signal_entry:entrySignal,entry_deviation_pct:entryDeviationPct,entry_deviation_over_0_5_pct:entryDeviation>0.005,entry_deviation_audit:"POST_FILL_ONLY_NO_AUTO_CANCEL",tp1_qty:actualTp1Qty,tp2_qty_target:actualTp2Qty,sl,tp1,tp2,tp_roi_cap_pct:20,tp_roi_cap_basis:"GROSS_ISOLATED_MARGIN_ROI_AT_5X",tp1_close_pct:75,tp2_close_pct:25,environment:"BINANCE_FUTURES_DEMO",protection:{sl:true,tp1:true,tp2:true},protection_verified:true,protection_verified_at:new Date().toISOString(),verified_algo_ids:verified.map((a:any)=>n(a.algoId))}}).eq("id",claim.id);
    results.push({signal_id:s.id,symbol:s.symbol,status:"OPEN_TP1_TP2_PENDING",entry_deviation_pct:entryDeviationPct,entry_deviation_over_0_5_pct:entryDeviation>0.005});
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
    const skipped=!entryPlaced&&/^(MARKET_MOVED_OVER_0_5_PERCENT_FROM_SIGNAL_ENTRY|SYMBOL_POSITION_ALREADY_OPEN|SYMBOL_OPEN_ORDERS_EXIST|SYMBOL_OPEN_ALGO_ORDERS_EXIST)$/.test(message);
    const finalStatus=entryPlaced?"EMERGENCY_CLOSE_REQUIRED":(skipped?"SKIPPED":"FAILED");
    await db.from("binance_demo_auto_trades").update({status:finalStatus,error:message,details:{failure_stage:message,skip_reason:skipped?message:null,protection_verified:false,emergency_close_attempted:entryPlaced,emergency_close_ok:emergency?.ok??null}}).eq("id",claim.id);
    results.push({signal_id:s.id,symbol:s.symbol,status:finalStatus,error:message});
    if(entryPlaced)break;
   }
  }
  return reply({ok:true,environment:"BINANCE_FUTURES_DEMO",stale_entry_audit:staleEntryAudit,management,pnl_sync:pnlSync,processed:results.length,results,orders_placed:results.filter(x=>String(x.status).startsWith("OPEN")).length});
 }catch(e){return reply({ok:false,error:e instanceof Error?e.message:"INTERNAL_ERROR"},500);}
});