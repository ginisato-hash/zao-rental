import {GroupError} from './group-order';
import {halfUpBps} from './pricing';

/** Arranger commission and net billing (Issue #47, Owner requirement 2026-11-29, TD #7256373251 / #7256427617).
 *
 * G = the customer-facing tax-inclusive group total AFTER every ordinary / per-member / group discount (the existing `confirmed_total_jpy`).
 * C = the arranger commission, computed from G (never from the pre-discount subtotal) with the same integer-yen rounding contract as the discounts (half-up in basis points).
 * N = G - C = what the arranger is invoiced and what is collected. The commission is a deduction on the invoice (net billing), not a separate payment to the arranger.
 * Tax is a separate concept (see group-invoice.ts); the arranger margin is never read as a tax amount.
 *
 * Application order (fixed): ordinary pricing -> per-member discount -> group discount -> G -> commission C -> net N. */
export const COMMISSION_METHODS=['NONE','FIXED_JPY','PERCENT_BPS'] as const;
export type CommissionMethod=typeof COMMISSION_METHODS[number];
export type CommissionInput={method:'NONE'}|{method:'FIXED_JPY'|'PERCENT_BPS';value:number;reason:string};
export const MAX_COMMISSION_FIXED_JPY=100_000_000;
const isInt=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v);

/** Throws a GroupError for anything but a well-formed commission. `NONE` is the default (0 yen). */
export function validateCommission(c:CommissionInput|undefined|null):CommissionInput{
 if(c===undefined||c===null)return {method:'NONE'};
 const x=c as Record<string,unknown>;
 if(x.method==='NONE'){if(Object.keys(x).some(k=>k!=='method'))throw new GroupError('COMMISSION_INVALID');return {method:'NONE'};}
 if(x.method!=='FIXED_JPY'&&x.method!=='PERCENT_BPS')throw new GroupError('COMMISSION_INVALID');
 if(!isInt(x.value)||x.value<1||x.value>(x.method==='PERCENT_BPS'?10000:MAX_COMMISSION_FIXED_JPY))throw new GroupError('COMMISSION_INVALID');
 if(typeof x.reason!=='string'||!x.reason.trim()||x.reason.trim().length>200||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(x.reason))throw new GroupError('COMMISSION_REASON_REQUIRED');
 return {method:x.method,value:x.value,reason:x.reason.trim()};
}
/** C for a gross G. 0 <= C <= G; a commission that would exceed G is refused (never clamped silently). */
export function computeCommission(input:CommissionInput|undefined|null,grossJpy:number):number{
 if(!isInt(grossJpy)||grossJpy<0)throw new GroupError('COMMISSION_INVALID');
 const c=validateCommission(input);
 const jpy=c.method==='NONE'?0:c.method==='FIXED_JPY'?c.value:halfUpBps(grossJpy,c.value);
 if(jpy>grossJpy)throw new GroupError('COMMISSION_EXCEEDS_TOTAL',422);
 return jpy;
}

export type BillingRecipient={kind:'CONTACT'|'ARRANGER';name:string;email:string;locale:'ja'|'en'};
export type ArrangerInput={useContact:true}|{useContact:false;name:string;email:string;locale?:'ja'|'en'};
const EMAIL=/^[^\s@<>"',;:()\[\]\\]{1,64}@[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const CONTROL=/[\u0000-\u001f\u007f<>]/;
/** Who is invoiced. `useContact` names the existing contact explicitly (never implied by a missing value); another arranger needs a name and a valid billing address. */
export function resolveRecipient(input:ArrangerInput|undefined|null,contact:{name:string;email:string;locale:'ja'|'en'}):BillingRecipient{
 if(input===undefined||input===null||input.useContact===true)return {kind:'CONTACT',name:contact.name,email:contact.email,locale:contact.locale};
 const a=input as {useContact:false;name?:unknown;email?:unknown;locale?:unknown};
 if(a.useContact!==false||typeof a.name!=='string'||!a.name.trim()||a.name.trim().length>120||CONTROL.test(a.name))throw new GroupError('ARRANGER_INVALID');
 if(typeof a.email!=='string'||a.email.length>254||!EMAIL.test(a.email.trim()))throw new GroupError('ARRANGER_INVALID');
 if(a.locale!==undefined&&a.locale!=='ja'&&a.locale!=='en')throw new GroupError('ARRANGER_INVALID');
 return {kind:'ARRANGER',name:a.name.trim(),email:a.email.trim(),locale:(a.locale as 'ja'|'en'|undefined)??contact.locale};
}
export const sameMailbox=(a:string,b:string)=>a.trim().toLowerCase()===b.trim().toLowerCase();

export const BILLING_VERSION='GROUP_BILLING_V1' as const;
/** The tax policy and issuer facts IN FORCE when the group was confirmed, kept inside the immutable billing snapshot: a later change of the protected settings never alters (or silently re-bases) an invoice
 *  that was already issued, and re-fetching / re-sending renders exactly these. `issuedAt` is the real first-issue instant. `sealSha256` is an audit field only (the stamp image itself is not stored here). */
export type BillingIssuance={policy:{taxRateBps:number;rounding:'FLOOR'|'ROUND'|'CEIL';commissionBasis:'NET'|'GROSS'};issuer:{legalName:string;address:string;registrationNumber:string;legalNameEn?:string;addressEn?:string};sealSha256:string|null;issuedAt:string};
/** The immutable billing contract written with the CONFIRMED quote. Invoices are produced from THIS (never recomputed from later price/discount changes). */
export type BillingSnapshot={
 version:typeof BILLING_VERSION;
 recipient:BillingRecipient;
 commission:CommissionInput&{by:string};
 grossJpy:number;commissionJpy:number;netJpy:number;
 invoiceNo:string;
 /** JST calendar date of the confirmation (the transaction date shown on the invoice). */
 issuedOn:string;
 /** WITH_CONFIRMATION: the invoice is attached to the confirmation notice (arranger = the representative). SEPARATE: its own mail to the arranger only. */
 delivery:'WITH_CONFIRMATION'|'SEPARATE';
 /** Present only when the invoice could be officially issued at confirmation (issuer, tax policy and seal configured). Absent = rendered later from the then-current settings. */
 issuance?:BillingIssuance;
};
export const invoiceNumber=(groupNumber:string)=>'INV-'+groupNumber;
/** Builds the snapshot for a confirmation. Pure: the caller supplies the confirmation instant's JST date and the operator. */
export function buildBilling(args:{grossJpy:number;commission?:CommissionInput|null;arranger?:ArrangerInput|null;contact:{name:string;email:string;locale:'ja'|'en'};groupNumber:string;issuedOn:string;by:string;
 /** The invoice can really be rendered right now. Only then may it ride on the confirmation notice (recipient = representative); otherwise it is its own notice so the confirmation is never held back by it. */
 attachToConfirmation?:boolean;issuance?:BillingIssuance|null}):BillingSnapshot{
 const commission=validateCommission(args.commission),commissionJpy=computeCommission(commission,args.grossJpy),recipient=resolveRecipient(args.arranger,args.contact);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(args.issuedOn))throw new GroupError('BILLING_INVALID');
 return {version:BILLING_VERSION,recipient,commission:{...commission,by:args.by},grossJpy:args.grossJpy,commissionJpy,netJpy:args.grossJpy-commissionJpy,invoiceNo:invoiceNumber(args.groupNumber),issuedOn:args.issuedOn,
  delivery:args.attachToConfirmation===true&&(recipient.kind==='CONTACT'||sameMailbox(recipient.email,args.contact.email))?'WITH_CONFIRMATION':'SEPARATE',
  ...(args.issuance?{issuance:args.issuance}:{})};
}
/** Reads a stored snapshot defensively (it is data from the database). Anything that does not reconcile is refused. */
export function parseBilling(v:unknown):BillingSnapshot{
 const b=v as BillingSnapshot|null;
 if(!b||typeof b!=='object'||b.version!==BILLING_VERSION||!b.recipient||!b.commission||![b.grossJpy,b.commissionJpy,b.netJpy].every(isInt)||b.commissionJpy<0||b.commissionJpy>b.grossJpy||b.netJpy!==b.grossJpy-b.commissionJpy
  ||typeof b.invoiceNo!=='string'||typeof b.issuedOn!=='string'||(b.delivery!=='WITH_CONFIRMATION'&&b.delivery!=='SEPARATE')||(b.recipient.kind!=='CONTACT'&&b.recipient.kind!=='ARRANGER')
  ||(b.issuance!==undefined&&(typeof b.issuance!=='object'||b.issuance===null||typeof b.issuance.issuedAt!=='string'||typeof b.issuance.policy!=='object'||typeof b.issuance.issuer!=='object')))throw new GroupError('BILLING_INVALID',500);
 return b;
}
