import {GroupError} from './group-order';
import {parseBilling,type BillingSnapshot} from './group-billing';
import {storeDisplayName} from './store-display';

/** Invoice (請求書) for a CONFIRMED group, built ONLY from the immutable confirmed quote snapshot + its billing snapshot (Issue #47, TD #7256373251 / #7256427617).
 * It is never recomputed from later prices or discounts, never contains body measurements, authentication secrets or internal personal data, and is an invoice (not a receipt).
 *
 * Tax follows the NTA content rules (qualified invoice: issuer, registration number, recipient, transaction date, transaction description, consideration and tax amount per tax rate,
 * applicable rate). All of it is displayed only when the confirmed issuer profile and tax policy exist (`InvoiceIssuer`/`InvoicePolicy`); nothing is invented. The tax amount of a
 * tax-inclusive consideration is rounded ONCE per invoice per rate (NTA 6371). */
export type InvoiceRounding='FLOOR'|'ROUND'|'CEIL';
/** How the arranger commission relates to the taxable consideration. NET: the commission is a reduction of the consideration, so the taxable (tax-inclusive) consideration is N.
 *  GROSS: the commission is a separate setoff that does not reduce the consideration: tax is on G and N is only the amount payable. This is an accounting-contract fact, never inferred. */
export type CommissionTaxBasis='NET'|'GROSS';
export type InvoicePolicy={taxRateBps:number;rounding:InvoiceRounding;commissionBasis:CommissionTaxBasis};
export type InvoiceIssuer={
 /** Official name and head-office address exactly as published in the NTA qualified-invoice-issuer database. */
 legalName:string;address:string;registrationNumber:string;
 /** English rendering of the issuer for English invoices (the registered name stays on the invoice). */
 legalNameEn?:string;addressEn?:string;
};
export const REGISTRATION_NUMBER=/^T\d{13}$/;
const isInt=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v);

export function validatePolicy(p:unknown):InvoicePolicy{
 const x=p as InvoicePolicy|null;
 if(!x||typeof x!=='object'||!isInt(x.taxRateBps)||x.taxRateBps<0||x.taxRateBps>10000||!['FLOOR','ROUND','CEIL'].includes(x.rounding)||!['NET','GROSS'].includes(x.commissionBasis))throw new GroupError('INVOICE_POLICY_INVALID',503);
 return {taxRateBps:x.taxRateBps,rounding:x.rounding,commissionBasis:x.commissionBasis};
}
export function validateIssuer(i:unknown):InvoiceIssuer{
 const x=i as InvoiceIssuer|null;
 if(!x||typeof x!=='object'||typeof x.legalName!=='string'||!x.legalName.trim()||typeof x.address!=='string'||!x.address.trim()||typeof x.registrationNumber!=='string'||!REGISTRATION_NUMBER.test(x.registrationNumber))throw new GroupError('INVOICE_ISSUER_INVALID',503);
 return x;
}
/** The tax portion of a tax-inclusive amount, rounded once. */
export function taxPortion(inclusiveJpy:number,rateBps:number,rounding:InvoiceRounding):number{
 if(!isInt(inclusiveJpy)||inclusiveJpy<0||!isInt(rateBps)||rateBps<0)throw new GroupError('INVOICE_TAX_INVALID',500);
 const num=BigInt(inclusiveJpy)*BigInt(rateBps),den=BigInt(10000+rateBps);
 return Number(rounding==='FLOOR'?num/den:rounding==='CEIL'?(num+den-1n)/den:(2n*num+den)/(2n*den));
}

const SPORT:Record<string,[string,string]>={SKI:['スキー','Ski'],SNOWBOARD:['スノーボード','Snowboard']};
const KIND:Record<string,[string,string]>={SET:['セット','set'],EQUIPMENT_ONLY:['板のみ','equipment only'],BOOTS_ONLY:['ブーツのみ','boots only'],POLES_ONLY:['ポールのみ','poles only']};
const AGE:Record<string,[string,string]>={ADULT:['大人','Adult'],KIDS:['キッズ','Kids']};
const TIER:Record<string,[string,string]>={REGULAR:['レギュラー','Regular'],PREMIUM:['プレミアム','Premium'],STANDARD:['スタンダード','Standard']};
/** Display names of a price-book product key (derived from the key's own structure; an unknown key is shown as itself, never guessed). */
export function productName(key:string):{ja:string;en:string}{
 const w=/^WEAR_SET_(ADULT|KIDS)$/.exec(key);if(w)return {ja:`ウェアセット（${AGE[w[1]!]![0]}）`,en:`Wear set (${AGE[w[1]!]![1]})`};
 const m=/^(SKI|SNOWBOARD)_(SET|EQUIPMENT_ONLY|BOOTS_ONLY|POLES_ONLY)_(ADULT|KIDS)_(REGULAR|PREMIUM|STANDARD)$/.exec(key);
 if(!m)return {ja:key,en:key};
 const [,s,k,a,t]=m as unknown as [string,string,string,string,string];
 const sp=SPORT[s]!,kd=KIND[k]!,ag=AGE[a]!,tr=TIER[t]!;
 return {ja:`${sp[0]}${kd[0]}（${ag[0]}・${tr[0]}）`,en:`${sp[1]} ${kd[1]} (${ag[1]}, ${tr[1]})`};
}
export function durationName(d:string):{ja:string;en:string}{
 if(d==='HALF_DAY_AM')return {ja:'半日（午前）',en:'Half day (AM)'};if(d==='HALF_DAY_PM')return {ja:'半日（午後）',en:'Half day (PM)'};
 const m=/^DAY_(\d{1,2})$/.exec(d);return m?{ja:`${Number(m[1])}日`,en:`${Number(m[1])} day${Number(m[1])===1?'':'s'}`}:{ja:d,en:d};
}

export type QuoteSnapshot={lines:{memberId?:string;items:{productKey:string;duration:string;unitJpy:number;lineJpy:number;bundleDiscountJpy?:number}[]}[];subtotalJpy:number;bundleDiscountJpy:number;memberDiscountJpy:number;groupDiscountJpy:number;totalJpy:number};
export type InvoiceGroup={groupNumber:string;label:string;period:{startDate:string;endDate:string};pickupStore:string;returnStore:string;memberCount:number};
export type InvoiceItem={productKey:string;name:{ja:string;en:string};duration:{ja:string;en:string};quantity:number;unitJpy:number;amountJpy:number};
export type InvoiceModel={
 invoiceNo:string;issuedOn:string;group:InvoiceGroup&{pickupStoreName:string;returnStoreName:string};
 billTo:{name:string};
 items:InvoiceItem[];
 subtotalJpy:number;bundleDiscountJpy:number;memberDiscountJpy:number;groupDiscountJpy:number;
 /** G: the customer-facing tax-inclusive total after discounts. */
 grossJpy:number;
 commission:{method:'NONE'|'FIXED_JPY'|'PERCENT_BPS';value:number|null;amountJpy:number};
 /** N: the amount invoiced. */
 netJpy:number;
 tax:null|{rateBps:number;basis:CommissionTaxBasis;rounding:InvoiceRounding;considerationInclusiveJpy:number;considerationExclusiveJpy:number;taxJpy:number};
 issuer:InvoiceIssuer|null;
 payment:'ON_SITE';
};
/** Builds the invoice content from the immutable snapshots. `issuer`/`policy` are optional here so the content (and a clearly marked TEST rendering) can be built without them; a REAL invoice
 * is only rendered by `renderInvoicePdf` when both are present and valid. */
export function buildInvoiceModel(args:{quote:QuoteSnapshot;billing:unknown;group:InvoiceGroup;issuer?:InvoiceIssuer|null;policy?:InvoicePolicy|null}):InvoiceModel{
 const b:BillingSnapshot=parseBilling(args.billing),q=args.quote;
 if(![q.subtotalJpy,q.bundleDiscountJpy,q.memberDiscountJpy,q.groupDiscountJpy,q.totalJpy].every(isInt)||q.subtotalJpy-q.bundleDiscountJpy-q.memberDiscountJpy-q.groupDiscountJpy!==q.totalJpy||q.totalJpy!==b.grossJpy)throw new GroupError('INVOICE_SNAPSHOT_MISMATCH',500);
 const rows=new Map<string,InvoiceItem>();
 for(const l of q.lines)for(const i of l.items){
  if(!isInt(i.unitJpy)||!isInt(i.lineJpy))throw new GroupError('INVOICE_SNAPSHOT_MISMATCH',500);
  const k=`${i.productKey}|${i.duration}|${i.unitJpy}`,r=rows.get(k);
  if(r){r.quantity+=1;r.amountJpy+=i.lineJpy;}else rows.set(k,{productKey:i.productKey,name:productName(i.productKey),duration:durationName(i.duration),quantity:1,unitJpy:i.unitJpy,amountJpy:i.lineJpy});
 }
 const items=[...rows.values()].sort((a,c)=>a.productKey.localeCompare(c.productKey)||a.duration.en.localeCompare(c.duration.en,'en',{numeric:true}));
 if(items.reduce((n,i)=>n+i.amountJpy,0)!==q.subtotalJpy)throw new GroupError('INVOICE_SNAPSHOT_MISMATCH',500);
 // The policy and issuer of the ISSUANCE (frozen with the confirmation) win over whatever is configured now.
 const issuerFrozen=b.issuance?validateIssuer(b.issuance.issuer):args.issuer?validateIssuer(args.issuer):null,policyFrozen=b.issuance?b.issuance.policy:args.policy;
 let tax:InvoiceModel['tax']=null;
 if(policyFrozen){
  const p=validatePolicy(policyFrozen),consideration=p.commissionBasis==='NET'?b.netJpy:b.grossJpy,taxJpy=taxPortion(consideration,p.taxRateBps,p.rounding);
  tax={rateBps:p.taxRateBps,basis:p.commissionBasis,rounding:p.rounding,considerationInclusiveJpy:consideration,considerationExclusiveJpy:consideration-taxJpy,taxJpy};
 }
 return {invoiceNo:b.invoiceNo,issuedOn:b.issuedOn,group:{...args.group,pickupStoreName:storeDisplayName(args.group.pickupStore),returnStoreName:storeDisplayName(args.group.returnStore)},billTo:{name:b.recipient.name},items,
  subtotalJpy:q.subtotalJpy,bundleDiscountJpy:q.bundleDiscountJpy,memberDiscountJpy:q.memberDiscountJpy,groupDiscountJpy:q.groupDiscountJpy,grossJpy:b.grossJpy,
  commission:{method:b.commission.method,value:b.commission.method==='NONE'?null:(b.commission as {value:number}).value,amountJpy:b.commissionJpy},netJpy:b.netJpy,tax,issuer:issuerFrozen,payment:'ON_SITE'};
}
