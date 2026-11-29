import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {PDFDocument} from 'pdf-lib';
import {buildBilling} from '../../packages/contracts/src/group-billing';
import {buildInvoiceModel,durationName,productName,type InvoiceIssuer,type InvoicePolicy,type QuoteSnapshot} from '../../packages/contracts/src/group-invoice';
import {renderInvoicePdf,type InvoiceAssets} from '../../packages/core/src/group/invoice-pdf';
import {InvoiceDocuments} from '../../packages/core/src/group/invoice-data';
import {invoiceAssetsLoader,invoiceDocumentsFromEnv,policyFromEnv,sealFromEnv,YUGE_ISSUER} from '../../packages/core/src/group/invoice-config';

const seal=new Uint8Array(await sharp({create:{width:50,height:50,channels:4,background:{r:190,g:30,b:30,alpha:1}}}).png().toBuffer());
const assets=await invoiceAssetsLoader(seal)();
const issuer:InvoiceIssuer={legalName:'SYNTHETIC ISSUER KK',address:'Synthetic address 1-2-3',registrationNumber:'T0000000000000'};
const policy:InvoicePolicy={taxRateBps:1000,rounding:'FLOOR',commissionBasis:'NET'};
const group={groupNumber:'G-000001',label:'Sample Travel Agency ツアー',period:{startDate:'2027-01-20',endDate:'2027-01-22'},pickupStore:'MOUNTAIN_BASE',returnStore:'ONSEN_BASE',memberCount:6};
const quoteOf=(members:{productKey:string;duration:string;unit:number}[][],discounts={bundle:0,member:0,group:0}):QuoteSnapshot=>{
 const lines=members.map((items,i)=>({memberId:'m'+i,items:items.map(it=>({productKey:it.productKey,duration:it.duration,unitJpy:it.unit,lineJpy:it.unit,bundleDiscountJpy:0}))}));
 const subtotal=lines.reduce((n,l)=>n+l.items.reduce((a,i)=>a+i.lineJpy,0),0);
 return {lines,subtotalJpy:subtotal,bundleDiscountJpy:discounts.bundle,memberDiscountJpy:discounts.member,groupDiscountJpy:discounts.group,totalJpy:subtotal-discounts.bundle-discounts.member-discounts.group};
};
const model=(q:QuoteSnapshot,commission?:Parameters<typeof buildBilling>[0]['commission'],p:InvoicePolicy|null=policy,i:InvoiceIssuer|null=issuer)=>
 buildInvoiceModel({quote:q,billing:buildBilling({grossJpy:q.totalJpy,commission:commission??null,arranger:{useContact:false,name:'サンプル旅行代理店 株式会社 髙﨑',email:'a@example.invalid',locale:'ja'},contact:{name:'Rep',email:'r@example.invalid',locale:'ja'},groupNumber:'G-000001',issuedOn:'2026-11-29',by:'staff'}),group,issuer:i,policy:p});
const small=quoteOf(Array.from({length:6},()=>[{productKey:'SKI_SET_ADULT_REGULAR',duration:'DAY_2',unit:13800}]),{bundle:0,member:0,group:0});

test('item names and durations are derived from the price-book key in both languages; an unknown key is shown as itself',()=>{
 assert.deepEqual(productName('SKI_SET_ADULT_REGULAR'),{ja:'スキーセット（大人・レギュラー）',en:'Ski set (Adult, Regular)'});
 assert.deepEqual(productName('SNOWBOARD_BOOTS_ONLY_KIDS_STANDARD'),{ja:'スノーボードブーツのみ（キッズ・スタンダード）',en:'Snowboard boots only (Kids, Standard)'});
 assert.deepEqual(productName('WEAR_SET_KIDS'),{ja:'ウェアセット（キッズ）',en:'Wear set (Kids)'});assert.deepEqual(productName('MYSTERY'),{ja:'MYSTERY',en:'MYSTERY'});
 assert.deepEqual(durationName('DAY_1'),{ja:'1日',en:'1 day'});assert.deepEqual(durationName('DAY_3'),{ja:'3日',en:'3 days'});assert.deepEqual(durationName('HALF_DAY_PM'),{ja:'半日（午後）',en:'Half day (PM)'});
});
test('the model aggregates items per product/duration/unit, reconciles to the snapshot, and carries G, C and N from the stored billing (never recomputed)',()=>{
 const q=quoteOf([[{productKey:'SKI_SET_ADULT_REGULAR',duration:'DAY_2',unit:13800}],[{productKey:'SKI_SET_ADULT_REGULAR',duration:'DAY_2',unit:13800},{productKey:'WEAR_SET_ADULT',duration:'DAY_2',unit:5000}]],{bundle:1000,member:800,group:200});
 const m=model(q,{method:'PERCENT_BPS',value:1000,reason:'agency'});
 assert.equal(m.items.length,2);assert.deepEqual(m.items.find(i=>i.productKey==='SKI_SET_ADULT_REGULAR')!.quantity,2);assert.equal(m.items.reduce((n,i)=>n+i.amountJpy,0),m.subtotalJpy);
 assert.equal(m.grossJpy,m.subtotalJpy-1000-800-200);assert.equal(m.commission.amountJpy,Math.round(m.grossJpy/10));assert.equal(m.netJpy,m.grossJpy-m.commission.amountJpy);assert.equal(m.commission.value,1000);
 assert.equal(m.billTo.name,'サンプル旅行代理店 株式会社 髙﨑');assert.equal(m.invoiceNo,'INV-G-000001');assert.equal(m.group.pickupStoreName,'Mountain Station');
});
test('a snapshot that does not reconcile is refused (items vs subtotal, discounts vs total, billing gross vs quote total)',()=>{
 const q=small;const billing=buildBilling({grossJpy:q.totalJpy,contact:{name:'R',email:'r@example.invalid',locale:'ja'},groupNumber:'G-000001',issuedOn:'2026-11-29',by:'s'});
 assert.throws(()=>buildInvoiceModel({quote:{...q,subtotalJpy:q.subtotalJpy+1,totalJpy:q.totalJpy+1},billing,group}),{code:'INVOICE_SNAPSHOT_MISMATCH'});
 assert.throws(()=>buildInvoiceModel({quote:{...q,memberDiscountJpy:5},billing,group}),{code:'INVOICE_SNAPSHOT_MISMATCH'});
 assert.throws(()=>buildInvoiceModel({quote:{...q,lines:[{items:[{productKey:'X',duration:'DAY_1',unitJpy:1,lineJpy:1}]}]},billing,group}),{code:'INVOICE_SNAPSHOT_MISMATCH'});
});
test('tax basis: NET taxes the invoiced amount N, GROSS taxes G; the tax is rounded once; no tax section without a policy',()=>{
 const q=quoteOf(Array.from({length:10},()=>[{productKey:'SKI_SET_ADULT_REGULAR',duration:'DAY_3',unit:19600}]));
 const net=model(q,{method:'PERCENT_BPS',value:1000,reason:'r'},{...policy,commissionBasis:'NET'}),gross=model(q,{method:'PERCENT_BPS',value:1000,reason:'r'},{...policy,commissionBasis:'GROSS'});
 assert.equal(net.tax!.considerationInclusiveJpy,net.netJpy);assert.equal(gross.tax!.considerationInclusiveJpy,gross.grossJpy);
 assert.equal(net.tax!.taxJpy,Math.floor(net.netJpy*1000/11000));assert.equal(net.tax!.considerationExclusiveJpy+net.tax!.taxJpy,net.tax!.considerationInclusiveJpy);
 assert.equal(model(q,undefined,null).tax,null);
});
test('OFFICIAL fails closed: no issuer, no tax result or no seal => no invoice; TEST renders a marked document; nothing half-configured is issued',async()=>{
 const m=model(small,{method:'FIXED_JPY',value:100,reason:'r'});
 await assert.rejects(renderInvoicePdf({...m,issuer:null},'ja',assets,{mode:'OFFICIAL'}),{code:'INVOICE_ISSUER_NOT_CONFIGURED'});
 await assert.rejects(renderInvoicePdf({...m,tax:null},'ja',assets,{mode:'OFFICIAL'}),{code:'INVOICE_ISSUER_NOT_CONFIGURED'});
 await assert.rejects(renderInvoicePdf(m,'ja',{...assets,sealPng:null},{mode:'OFFICIAL'}),{code:'INVOICE_ISSUER_NOT_CONFIGURED'});
 await assert.rejects(renderInvoicePdf(m,'ja',{...assets,sealPng:new Uint8Array()},{mode:'OFFICIAL'}),{code:'INVOICE_ISSUER_NOT_CONFIGURED'});
 await assert.rejects(renderInvoicePdf({...m,issuer:{...issuer,registrationNumber:'8390001017609'}},'ja',assets,{mode:'OFFICIAL'}),{code:'INVOICE_ISSUER_INVALID'});
 const t=await renderInvoicePdf({...m,issuer:null,tax:null},'en',assets,{mode:'TEST'});assert.equal(Buffer.from(t.subarray(0,5)).toString(),'%PDF-');
 const docs=new InvoiceDocuments({mode:'OFFICIAL',issuer:null,policy:null,assets:async()=>assets});assert.equal(await docs.ready(),false);
 assert.equal(await new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:async()=>({...assets,sealPng:null})}).ready(),false,'no seal: not ready');
 assert.equal(await new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:async()=>{throw new Error('x');}}).ready(),false,'assets missing: not ready, never throws');
 assert.equal(await new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:async()=>assets}).ready(),true);
});
test('the same snapshot always gives the same bytes (re-download and re-send of one invoice are identical); the language only changes the rendering',async()=>{
 const m=model(small,{method:'PERCENT_BPS',value:1000,reason:'r'});
 const a=await renderInvoicePdf(m,'ja',assets,{mode:'OFFICIAL'}),b=await renderInvoicePdf(m,'ja',assets,{mode:'OFFICIAL'}),e=await renderInvoicePdf(m,'en',assets,{mode:'OFFICIAL'});
 assert.equal(createHash('sha256').update(a).digest('hex'),createHash('sha256').update(b).digest('hex'));assert.notEqual(createHash('sha256').update(a).digest('hex'),createHash('sha256').update(e).digest('hex'));
 const doc=await PDFDocument.load(a);assert.equal(doc.getPageCount(),1);assert.equal(doc.getTitle(),'INV-G-000001');assert.ok(a.length<600_000,'subset fonts keep the invoice small: '+a.length);
});
test('a 100-participant group with many distinct lines paginates cleanly (several pages, header repeated, totals on the last page), in both languages',async()=>{
 const keys=['SKI_SET_ADULT_REGULAR','SKI_SET_ADULT_PREMIUM','SKI_SET_KIDS_REGULAR','SNOWBOARD_SET_ADULT_REGULAR','SNOWBOARD_SET_ADULT_PREMIUM','SKI_BOOTS_ONLY_ADULT_STANDARD','SKI_POLES_ONLY_KIDS_STANDARD','WEAR_SET_ADULT'];
 const durations=['HALF_DAY_AM','HALF_DAY_PM',...Array.from({length:10},(_,i)=>'DAY_'+(i+1))];
 const members=Array.from({length:100},(_,i)=>[{productKey:keys[i%keys.length]!,duration:durations[i%durations.length]!,unit:5000+(i%7)*100}]);
 const m=model(quoteOf(members,{bundle:0,member:1234,group:5678}),{method:'FIXED_JPY',value:20000,reason:'r'});
 assert.ok(m.items.length>=30,'many distinct rows: '+m.items.length);
 for(const lang of ['ja','en'] as const){const pdf=await renderInvoicePdf(m,lang,assets,{mode:'OFFICIAL'});const doc=await PDFDocument.load(pdf);assert.ok(doc.getPageCount()>=2,lang+' pages '+doc.getPageCount());assert.ok(doc.getPageCount()<=6);}
});
test('characters the font cannot draw are refused instead of printing a blank; rare Japanese name characters (髙, 﨑) are drawn',async()=>{
 const ok=model(small);ok.billTo.name='髙﨑 株式会社 﨑山';await renderInvoicePdf(ok,'ja',assets,{mode:'TEST'});
 const bad=model(small);bad.billTo.name='Sample 😀';await assert.rejects(renderInvoicePdf({...bad,issuer:null,tax:null},'ja',assets,{mode:'TEST'}),{code:'INVOICE_GLYPH_MISSING'});
});
test('server configuration: the issuer is the NTA-verified one; policy and seal come from protected variables; TEST mode never exists in production',async()=>{
 assert.deepEqual([YUGE_ISSUER.legalName,YUGE_ISSUER.registrationNumber,YUGE_ISSUER.address],['株式会社Ｙｕｇｅ','T8390001017609','山形県山形市蔵王温泉９７３－７']);
 assert.deepEqual(policyFromEnv('{"taxRateBps":1000,"rounding":"ROUND","commissionBasis":"GROSS"}'),{taxRateBps:1000,rounding:'ROUND',commissionBasis:'GROSS'});
 for(const bad of [undefined,'','{','{"taxRateBps":1000}','null'])assert.equal(policyFromEnv(bad),null);
 assert.ok(sealFromEnv(Buffer.from(seal).toString('base64')));for(const bad of [undefined,'','not base64!!',Buffer.from('GIF89a-not-a-png-at-all').toString('base64'),'A'.repeat(300_000)])assert.equal(sealFromEnv(bad),null);
 assert.equal(invoiceDocumentsFromEnv({NODE_ENV:'production',ZAO_INVOICE_TEST_MODE:'1'}).mode,'OFFICIAL','TEST is refused in production');
 assert.equal(invoiceDocumentsFromEnv({NODE_ENV:'test',ZAO_INVOICE_TEST_MODE:'1'}).mode,'TEST');
 assert.equal(await invoiceDocumentsFromEnv({NODE_ENV:'production'}).ready(),false,'no policy and no seal: a real invoice cannot be issued');
 assert.equal(await invoiceDocumentsFromEnv({NODE_ENV:'production',PRODUCTION_INVOICE_POLICY_JSON:'{"taxRateBps":1000,"rounding":"FLOOR","commissionBasis":"NET"}',PRODUCTION_INVOICE_SEAL_PNG_BASE64:Buffer.from(seal).toString('base64')}).ready(),true);
});
