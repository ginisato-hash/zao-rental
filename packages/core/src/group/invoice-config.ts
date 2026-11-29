import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {validateIssuer,validatePolicy,type InvoiceIssuer,type InvoicePolicy} from '../../../contracts/src/group-invoice';
import type {InvoiceAssets} from './invoice-pdf';
import {InvoiceDocuments} from './invoice-data';

/** Server-side composition of the invoice generator (Issue #47, TD #7256427617).
 *
 * ISSUER: 株式会社Ｙｕｇｅ, T8390001017609, 山形県山形市蔵王温泉９７３－７ exactly as published in the National Tax Agency qualified-invoice-issuer database
 * (https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=8390001017609, registered 令和6年5月9日, read on 2026-11-29). These are public facts, so they live in code.
 * TAX POLICY (rate, rounding, how the arranger commission relates to the taxable consideration) is an accounting-contract decision: it is read from the protected server-side variable
 * PRODUCTION_INVOICE_POLICY_JSON and is never defaulted. SEAL: the Owner's official seal image is NOT in the repository or any public asset; it is read from the protected server-side variable
 * PRODUCTION_INVOICE_SEAL_PNG_BASE64. Missing policy or seal => a real invoice is not rendered (fail-closed); nothing is invented.
 * TEST mode (local development and tests only, never in production) renders a clearly marked TEST invoice with synthetic content. */
export const YUGE_ISSUER:InvoiceIssuer=Object.freeze({legalName:'株式会社Ｙｕｇｅ',address:'山形県山形市蔵王温泉９７３－７',registrationNumber:'T8390001017609',legalNameEn:'Yuge Co., Ltd.',addressEn:'973-7 Zao Onsen, Yamagata-shi, Yamagata'});
export const TEST_POLICY:InvoicePolicy=Object.freeze({taxRateBps:1000,rounding:'FLOOR',commissionBasis:'NET'});

const FILES={fontRegular:'NotoSansJP-Regular.ttf',fontBold:'NotoSansJP-Bold.ttf',logoPng:'logo-stacked-black.png'} as const;
/** Where the bundled assets are found at run time: from the application directory, the repository root (build/test) or a monorepo working directory. */
export function invoiceAssetDirectory(cwd:string=process.cwd()):string|null{
 for(const d of [join(cwd,'assets/invoice'),join(cwd,'apps/web/assets/invoice'),join(cwd,'..','..','apps/web/assets/invoice'),join(cwd,'..','apps/web/assets/invoice')])if(existsSync(join(d,FILES.logoPng)))return d;
 return null;
}
const cache=new Map<string,Promise<Uint8Array>>();
const file=(dir:string,name:string)=>{const k=join(dir,name);let p=cache.get(k);if(!p){p=readFile(k).then(b=>new Uint8Array(b));cache.set(k,p);p.catch(()=>cache.delete(k));}return p;};
/** The official logo (PNG) used for the name part of the PDF and of the e-mails. */
export function brandLogoLoader(cwd?:string):()=>Promise<Uint8Array>{return async()=>{const d=invoiceAssetDirectory(cwd);if(!d)throw new Error('INVOICE_ASSETS_NOT_FOUND');return file(d,FILES.logoPng);};}
export function invoiceAssetsLoader(sealPng:Uint8Array|null,cwd?:string):()=>Promise<InvoiceAssets>{
 return async()=>{const d=invoiceAssetDirectory(cwd);if(!d)throw new Error('INVOICE_ASSETS_NOT_FOUND');
  const [fontRegular,fontBold,logoPng]=await Promise.all([file(d,FILES.fontRegular),file(d,FILES.fontBold),file(d,FILES.logoPng)]);return {fontRegular,fontBold,logoPng,sealPng};};
}
const PNG=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
/** The seal from its protected variable: base64 of a PNG of at most 200 KB. Anything else is "no seal". */
export function sealFromEnv(value:string|undefined):Uint8Array|null{
 if(!value||value.length>280_000||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))return null;
 const b=Buffer.from(value,'base64');return b.length>8&&b.length<=200_000&&b.subarray(0,8).equals(PNG)?new Uint8Array(b):null;
}
export function policyFromEnv(value:string|undefined):InvoicePolicy|null{
 if(!value)return null;try{return validatePolicy(JSON.parse(value));}catch{return null;}
}
export type InvoiceEnv={NODE_ENV?:string;VERCEL_ENV?:string;ZAO_INVOICE_TEST_MODE?:string;PRODUCTION_INVOICE_POLICY_JSON?:string;PRODUCTION_INVOICE_SEAL_PNG_BASE64?:string};
/** The invoice generator for this process. TEST only outside production and only when explicitly switched on. */
/** `allowTest=false` is passed by the production runtime composition: there a TEST invoice is impossible whatever the environment says. Otherwise TEST also needs a non-production NODE_ENV and no Vercel deployment identity. */
export function invoiceDocumentsFromEnv(env:InvoiceEnv=process.env as InvoiceEnv,cwd?:string,allowTest=true):InvoiceDocuments{
 if(allowTest&&env.ZAO_INVOICE_TEST_MODE==='1'&&env.NODE_ENV!=='production'&&env.VERCEL_ENV===undefined)return new InvoiceDocuments({mode:'TEST',issuer:null,policy:TEST_POLICY,assets:invoiceAssetsLoader(null,cwd)});
 return new InvoiceDocuments({mode:'OFFICIAL',issuer:validateIssuer(YUGE_ISSUER),policy:policyFromEnv(env.PRODUCTION_INVOICE_POLICY_JSON),assets:invoiceAssetsLoader(sealFromEnv(env.PRODUCTION_INVOICE_SEAL_PNG_BASE64),cwd)});
}
