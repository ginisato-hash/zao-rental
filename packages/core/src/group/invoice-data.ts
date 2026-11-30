import type {PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {GroupError} from '../../../contracts/src/group-order';
import {buildBilling,parseBilling,type BillingIssuance,type BillingSnapshot} from '../../../contracts/src/group-billing';
import {buildInvoiceModel,validateIssuer,validatePolicy,type InvoiceGroup,type InvoiceIssuer,type InvoiceModel,type InvoicePolicy,type QuoteSnapshot} from '../../../contracts/src/group-invoice';
import {renderInvoicePdf,type InvoiceAssets,type InvoiceMode} from './invoice-pdf';

type Conn=Pick<PoolClient,'query'>;
const jst=(d:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo'}).format(d);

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
 const billing=derived?buildBilling({grossJpy:quote.totalJpy,commission:null,arranger:null,contact:{name:g.contact_name,email:g.contact_email,locale:g.locale},groupNumber:g.group_number,issuedOn:jst(g.confirmed_at),by:g.confirmed_by??'system'}):parseBilling(q.billing);
 if(!derived&&billing.commissionJpy!==Number(q.commission_jpy))throw new GroupError('BILLING_INVALID',500);
 return {groupId:g.id,status:g.status,group:{groupNumber:g.group_number,label:g.group_label,period:g.period,pickupStore:g.pickup_store,returnStore:g.return_store,memberCount:g.member_count},quote,billing,derived,contactEmail:g.contact_email,groupLocale:g.locale};
}

/** Issuer facts, tax policy and the way assets are obtained. `issuer`/`policy` come from the confirmed server-side profile; with `mode:'OFFICIAL'` anything missing fails closed. */
export type InvoiceDocumentsConfig={mode:InvoiceMode;issuer:InvoiceIssuer|null;policy:InvoicePolicy|null;assets:()=>Promise<InvoiceAssets>};
export type InvoiceDocument={filename:string;contentType:'application/pdf';bytes:Uint8Array;model:InvoiceModel;lang:'ja'|'en'};
export class InvoiceDocuments{
 constructor(private cfg:InvoiceDocumentsConfig){}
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
  // An invoice issued with its frozen settings (billing.issuance) is rendered from THOSE, so the current protected settings are only required for one that has none.
  if(official&&!src.billing.issuance&&(!this.cfg.issuer||!this.cfg.policy))throw new GroupError('INVOICE_ISSUER_NOT_CONFIGURED',503);
  const issuer=this.cfg.issuer?validateIssuer(this.cfg.issuer):null,policy=this.cfg.policy?validatePolicy(this.cfg.policy):null;
  const model=buildInvoiceModel({quote:src.quote,billing:src.billing,group:src.group,issuer,policy});
  const assets=await this.cfg.assets();
  // The seal is part of what was issued: after a seal rotation an issued invoice is never silently re-stamped with a different image.
  const frozenSeal=src.billing.issuance?.sealSha256;
  if(official&&frozenSeal&&createHash('sha256').update(assets.sealPng??new Uint8Array()).digest('hex')!==frozenSeal)throw new GroupError('INVOICE_SEAL_CHANGED',503);
  const bytes=await renderInvoicePdf(model,lang,assets,{mode:this.cfg.mode});
  return {filename:`Invoice_${src.group.groupNumber}.pdf`,contentType:'application/pdf',bytes,model,lang};
 }
}
