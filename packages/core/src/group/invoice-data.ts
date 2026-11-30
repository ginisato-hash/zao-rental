import type {Pool,PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {GroupError} from '../../../contracts/src/group-order';
import {buildBilling,parseBilling,type BillingIssuance,type BillingSnapshot} from '../../../contracts/src/group-billing';
import {buildInvoiceModel,validateIssuer,validatePolicy,type InvoiceGroup,type InvoiceIssuer,type InvoiceModel,type InvoicePolicy,type QuoteSnapshot} from '../../../contracts/src/group-invoice';
import {renderInvoicePdf,type InvoiceAssets,type InvoiceMode} from './invoice-pdf';

type Conn=Pick<PoolClient,'query'>;
const jst=(d:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo'}).format(d);
const sha256=(b:Uint8Array)=>createHash('sha256').update(b).digest('hex');

/** Durable first-issue record (append-only `group_events`, no schema change). An invoice that was not frozen at confirmation (settings or seal were not ready then, or the group predates the billing
 *  snapshot) is frozen ONCE, the first time a real invoice is rendered: issuer, tax policy, seal hash and the real issue date. The seal image itself is kept per hash (`GROUP_INVOICE_SEAL`), so after a seal
 *  rotation an already-issued invoice is still re-rendered byte-identically from the stored copy. Both event types are internal: never listed in the timeline and never notifiable. */
export const INVOICE_FROZEN_EVENT='GROUP_INVOICE_FROZEN',INVOICE_SEAL_EVENT='GROUP_INVOICE_SEAL';
type Frozen={issuance:BillingIssuance;issuedOn:string};
async function readFrozen(c:Conn,groupId:string):Promise<Frozen|null>{
 const r=(await c.query<{payload:{issuance?:BillingIssuance;issuedOn?:string}}>('SELECT payload FROM group_events WHERE group_id=$1 AND event_type=$2 ORDER BY id LIMIT 1',[groupId,INVOICE_FROZEN_EVENT])).rows[0];
 if(!r)return null;
 const i=r.payload.issuance,on=r.payload.issuedOn;
 if(!i||typeof i.issuedAt!=='string'||typeof i.sealSha256!=='string'||!/^[a-f0-9]{64}$/.test(i.sealSha256)||typeof on!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(on))throw new GroupError('BILLING_INVALID',500);
 validatePolicy(i.policy);validateIssuer(i.issuer);
 return {issuance:i,issuedOn:on};
}
/** Keeps one copy of the seal image per hash for this group (idempotent). Only an image whose hash is the given one is stored. */
export async function ensureSealCopy(c:Conn,groupId:string,revision:number,hash:string,png:Uint8Array):Promise<void>{
 if(sha256(png)!==hash)return;
 if((await c.query("SELECT 1 FROM group_events WHERE group_id=$1 AND event_type=$2 AND payload->>'sealSha256'=$3 LIMIT 1",[groupId,INVOICE_SEAL_EVENT,hash])).rowCount)return;
 await c.query('INSERT INTO group_events(group_id,revision,event_type,actor,payload) VALUES($1,$2,$3,$4,$5)',[groupId,revision,INVOICE_SEAL_EVENT,'system:invoice',JSON.stringify({sealSha256:hash,png:Buffer.from(png).toString('base64')})]);
}
async function readSealCopy(c:Conn,groupId:string,hash:string):Promise<Uint8Array|null>{
 const r=(await c.query<{png:string}>("SELECT payload->>'png' AS png FROM group_events WHERE group_id=$1 AND event_type=$2 AND payload->>'sealSha256'=$3 ORDER BY id LIMIT 1",[groupId,INVOICE_SEAL_EVENT,hash])).rows[0];
 if(!r||typeof r.png!=='string')return null;
 const b=new Uint8Array(Buffer.from(r.png,'base64'));return sha256(b)===hash?b:null;
}

/** Everything an invoice needs, read from the CONFIRMED rows only (the immutable confirmed quote + its billing snapshot). */
export type InvoiceSource={groupId:string;status:string;group:InvoiceGroup;quote:QuoteSnapshot;billing:BillingSnapshot;
 /** True for a group confirmed before the billing snapshot existed: zero commission, the representative as the recipient, derived once from the same immutable quote. */
 derived:boolean;contactEmail:string;groupLocale:'ja'|'en'};

/** Reads the invoice source of a CONFIRMED group. Null if the group is not CONFIRMED (an invoice is only ever produced for a confirmed contract). */
export async function loadInvoiceSource(c:Conn,groupId:string):Promise<InvoiceSource|null>{
 const g=(await c.query<{id:string;group_number:string;status:string;group_label:string;period:{startDate:string;endDate:string};pickup_store:string;return_store:string;member_count:number;
  contact_name:string;contact_email:string;locale:'ja'|'en';confirmed_quote_id:string|null;confirmed_at:Date|null;confirmed_by:string|null}>(
  'SELECT id,group_number,status,group_label,period,pickup_store,return_store,member_count,contact_name,contact_email,locale,confirmed_quote_id,confirmed_at,confirmed_by FROM group_orders WHERE id=$1',[groupId])).rows[0];
 if(!g||g.status!=='CONFIRMED'||!g.confirmed_quote_id||!g.confirmed_at)return null;
 const q=(await c.query<{lines:QuoteSnapshot['lines'];subtotal_jpy:string;bundle_discount_jpy:string;member_discount_jpy:string;group_discount_jpy:string;total_jpy:string;commission_jpy:string;billing:unknown}>(
  "SELECT lines,subtotal_jpy,bundle_discount_jpy,member_discount_jpy,group_discount_jpy,total_jpy,commission_jpy,billing FROM group_quotes WHERE id=$1 AND kind='CONFIRMED'",[g.confirmed_quote_id])).rows[0];
 if(!q)return null;
 const quote:QuoteSnapshot={lines:q.lines,subtotalJpy:Number(q.subtotal_jpy),bundleDiscountJpy:Number(q.bundle_discount_jpy),memberDiscountJpy:Number(q.member_discount_jpy),groupDiscountJpy:Number(q.group_discount_jpy),totalJpy:Number(q.total_jpy)};
 const derived=q.billing===null||q.billing===undefined;
 let billing=derived?buildBilling({grossJpy:quote.totalJpy,commission:null,arranger:null,contact:{name:g.contact_name,email:g.contact_email,locale:g.locale},groupNumber:g.group_number,issuedOn:jst(g.confirmed_at),by:g.confirmed_by??'system'}):parseBilling(q.billing);
 if(!derived&&billing.commissionJpy!==Number(q.commission_jpy))throw new GroupError('BILLING_INVALID',500);
 // First issuance of a group that was not frozen at confirmation: its stored settings and real issue date win over whatever is configured now.
 if(!billing.issuance){const f=await readFrozen(c,g.id);if(f)billing={...billing,issuance:f.issuance,issuedOn:f.issuedOn};}
 return {groupId:g.id,status:g.status,group:{groupNumber:g.group_number,label:g.group_label,period:g.period,pickupStore:g.pickup_store,returnStore:g.return_store,memberCount:g.member_count},quote,billing,derived,contactEmail:g.contact_email,groupLocale:g.locale};
}

/** Issuer facts, tax policy and the way assets are obtained. `issuer`/`policy` come from the confirmed server-side profile; with `mode:'OFFICIAL'` anything missing fails closed. */
export type InvoiceDocumentsConfig={mode:InvoiceMode;issuer:InvoiceIssuer|null;policy:InvoicePolicy|null;assets:()=>Promise<InvoiceAssets>;
 /** The group database role: lets the generator keep the first-issue record and the seal copy (see INVOICE_FROZEN_EVENT). Without it nothing is persisted (TEST mode, unit tests). */
 pool?:Pick<Pool,'connect'>|null};
export type InvoiceDocument={filename:string;contentType:'application/pdf';bytes:Uint8Array;model:InvoiceModel;lang:'ja'|'en'};
export class InvoiceDocuments{
 constructor(private cfg:InvoiceDocumentsConfig){}
 /** Binds the group database role after construction (the web route builds the generator before its pool exists). */
 attach(pool:Pick<Pool,'connect'>){if(!this.cfg.pool)this.cfg={...this.cfg,pool};return this;}
 /** The current seal image, for the confirmation transaction to keep a copy of (null when none is configured). Never throws. */
 async sealBytes():Promise<Uint8Array|null>{try{const a=await this.cfg.assets();return a.sealPng&&a.sealPng.length>0?a.sealPng:null;}catch{return null;}}
 get mode(){return this.cfg.mode;}
 /** True when a REAL invoice can be rendered (issuer, policy and, through the asset loader, the seal). */
 /** The settings to freeze into the billing snapshot at confirmation, or null when a real invoice cannot be issued now (TEST mode, no issuer/policy, no seal). Never throws. */
 async issuance():Promise<Omit<BillingIssuance,'issuedAt'>|null>{
  if(this.cfg.mode!=='OFFICIAL'||!this.cfg.issuer||!this.cfg.policy)return null;
  try{
   const a=await this.cfg.assets();if(!a.sealPng||a.sealPng.length===0)return null;
   return {policy:validatePolicy(this.cfg.policy),issuer:validateIssuer(this.cfg.issuer),sealSha256:createHash('sha256').update(a.sealPng).digest('hex')};
  }catch{return null;}
 }
 get official(){return this.cfg.mode==='OFFICIAL'&&this.cfg.issuer!==null&&this.cfg.policy!==null;}
 /** True when an invoice can really be rendered NOW: configuration complete (OFFICIAL: issuer, policy and the seal) and the bundled fonts/logo loadable. Never throws. */
 async ready():Promise<boolean>{
  try{
   if(this.cfg.mode==='OFFICIAL'&&(!this.cfg.issuer||!this.cfg.policy))return false;
   const a=await this.cfg.assets();
   return a.fontRegular.length>0&&a.fontBold.length>0&&a.logoPng.length>0&&(this.cfg.mode==='TEST'||(a.sealPng?.length??0)>0);
  }catch{return false;}
 }
 async render(src:InvoiceSource,lang:'ja'|'en'):Promise<InvoiceDocument>{
  const official=this.cfg.mode==='OFFICIAL';
  const assets=await this.cfg.assets();
  const pool=official?this.cfg.pool??null:null;
  const overlay=(f:Frozen):InvoiceSource=>({...src,billing:{...src.billing,issuance:f.issuance,issuedOn:f.issuedOn}});
  if(pool&&!src.billing.issuance){
   // First real issuance of a group that was not frozen at confirmation. The PDF is produced FIRST from the candidate settings: if it cannot be produced nothing is persisted and the group stays unissued (a later
   // success is then the first issuance, with its own settings, date and seal). Only a PDF that really exists is frozen durably; concurrent successes converge on the first persisted record.
   const cand=await this.issuance();
   if(cand&&assets.sealPng){
    const now=new Date(),trial:Frozen={issuance:{...cand,issuedAt:now.toISOString()},issuedOn:jst(now)};
    const doc=await this.compose(overlay(trial),lang,assets,null);
    const f=await freezeIssuance(pool,src.groupId,trial,assets.sealPng);
    return f===trial?doc:this.compose(overlay(f),lang,assets,pool);
   }
  }
  return this.compose(src,lang,assets,pool);
 }
 /** Builds the document of an invoice from `source` (frozen settings win over the current ones). `pool` is where the seal copy is kept and read; null writes nothing. */
 private async compose(source:InvoiceSource,lang:'ja'|'en',assets0:InvoiceAssets,pool:Pick<Pool,'connect'>|null):Promise<InvoiceDocument>{
  const official=this.cfg.mode==='OFFICIAL';
  let assets=assets0;
  // An invoice issued with its frozen settings (billing.issuance) is rendered from THOSE, so the current protected settings are only required for one that has none.
  if(official&&!source.billing.issuance&&(!this.cfg.issuer||!this.cfg.policy))throw new GroupError('INVOICE_ISSUER_NOT_CONFIGURED',503);
  const issuer=this.cfg.issuer?validateIssuer(this.cfg.issuer):null,policy=this.cfg.policy?validatePolicy(this.cfg.policy):null;
  const model=buildInvoiceModel({quote:source.quote,billing:source.billing,group:source.group,issuer,policy});
  // The seal is part of what was issued. If it was rotated since, the stored copy of the issued seal is used, so the issued invoice stays byte-identical; without a copy it is refused, never re-stamped.
  const frozenSeal=source.billing.issuance?.sealSha256;
  if(official&&frozenSeal){
   const cur=sha256(assets.sealPng??new Uint8Array());
   if(cur===frozenSeal){if(pool)await keepSealCopy(pool,source.groupId,frozenSeal,assets.sealPng!);}
   else{
    const copy=pool?await loadSealCopy(pool,source.groupId,frozenSeal):null;
    if(!copy)throw new GroupError('INVOICE_SEAL_CHANGED',503);
    assets={...assets,sealPng:copy};
   }
  }
  const bytes=await renderInvoicePdf(model,lang,assets,{mode:this.cfg.mode});
  return {filename:`Invoice_${source.group.groupNumber}.pdf`,contentType:'application/pdf',bytes,model,lang};
 }
}
async function inTx<T>(pool:Pick<Pool,'connect'>,fn:(c:PoolClient)=>Promise<T>):Promise<T>{
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query("SELECT set_config('zao.group_op','on',true),set_config('zao.actor','system:invoice',true)");const r=await fn(c);await c.query('COMMIT');return r;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
async function freezeIssuance(pool:Pick<Pool,'connect'>,groupId:string,cand:Frozen,seal:Uint8Array):Promise<Frozen>{
 return inTx(pool,async c=>{
  const g=(await c.query<{revision:number;status:string}>('SELECT revision,status FROM group_orders WHERE id=$1 FOR UPDATE',[groupId])).rows[0];
  if(!g||g.status!=='CONFIRMED')throw new GroupError('INVOICE_NOT_AVAILABLE',409);
  let f=await readFrozen(c,groupId);
  if(!f){await c.query('INSERT INTO group_events(group_id,revision,event_type,actor,payload) VALUES($1,$2,$3,$4,$5)',[groupId,g.revision,INVOICE_FROZEN_EVENT,'system:invoice',JSON.stringify(cand)]);f=cand;}
  if(f.issuance.sealSha256)await ensureSealCopy(c,groupId,g.revision,f.issuance.sealSha256,seal);
  return f;
 });
}
async function keepSealCopy(pool:Pick<Pool,'connect'>,groupId:string,hash:string,png:Uint8Array){
 if(await loadSealCopy(pool,groupId,hash))return;
 await inTx(pool,async c=>{
  const g=(await c.query<{revision:number}>('SELECT revision FROM group_orders WHERE id=$1 FOR UPDATE',[groupId])).rows[0];
  if(g)await ensureSealCopy(c,groupId,g.revision,hash,png);
 });
}
async function loadSealCopy(pool:Pick<Pool,'connect'>,groupId:string,hash:string):Promise<Uint8Array|null>{
 const c=await pool.connect();try{return await readSealCopy(c,groupId,hash);}finally{c.release();}
}
