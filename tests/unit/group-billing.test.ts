import test from 'node:test';
import assert from 'node:assert/strict';
import {BILLING_VERSION,buildBilling,computeCommission,parseBilling,resolveRecipient,sameMailbox,validateCommission} from '../../packages/contracts/src/group-billing';
import {halfUpBps} from '../../packages/contracts/src/pricing';
import {taxPortion,validateIssuer,validatePolicy} from '../../packages/contracts/src/group-invoice';

const contact={name:'Rep',email:'rep@example.invalid',locale:'ja' as const};
const base={grossJpy:90000,contact,groupNumber:'G-000001',issuedOn:'2026-11-29',by:'staff'};

test('commission: the Owner example (G 90,000, 10%) gives C 9,000 and N 81,000; fixed and percentage both work; default is 0',()=>{
 assert.equal(computeCommission({method:'PERCENT_BPS',value:1000,reason:'agency'},90000),9000);
 assert.equal(computeCommission({method:'FIXED_JPY',value:9000,reason:'agency'},90000),9000);
 assert.equal(computeCommission({method:'NONE'},90000),0);assert.equal(computeCommission(undefined,90000),0);assert.equal(computeCommission(null,90000),0);
 const b=buildBilling({...base,commission:{method:'PERCENT_BPS',value:1000,reason:'agency'}});assert.deepEqual([b.grossJpy,b.commissionJpy,b.netJpy],[90000,9000,81000]);
});
test('commission uses the same half-up integer rounding as the discounts, 0 <= C <= G, never clamped',()=>{
 for(const [g,bps] of [[1,5000],[3,3333],[99999,1],[12345,2500],[0,1000]] as const)assert.equal(computeCommission({method:'PERCENT_BPS',value:bps,reason:'r'},g),halfUpBps(g,bps));
 assert.equal(computeCommission({method:'PERCENT_BPS',value:10000,reason:'r'},777),777,'100% is allowed (N = 0)');
 assert.equal(computeCommission({method:'FIXED_JPY',value:777,reason:'r'},777),777);
 assert.throws(()=>computeCommission({method:'FIXED_JPY',value:778,reason:'r'},777),{code:'COMMISSION_EXCEEDS_TOTAL'});
 assert.throws(()=>computeCommission({method:'FIXED_JPY',value:1,reason:'r'},0),{code:'COMMISSION_EXCEEDS_TOTAL'});
});
test('commission validation refuses fractions, zero, negatives, unsafe numbers, missing reason and unknown shapes',()=>{
 const bad=[{method:'FIXED_JPY',value:0,reason:'r'},{method:'FIXED_JPY',value:-1,reason:'r'},{method:'FIXED_JPY',value:1.5,reason:'r'},{method:'FIXED_JPY',value:'100',reason:'r'},{method:'FIXED_JPY',value:100_000_001,reason:'r'},
  {method:'PERCENT_BPS',value:0,reason:'r'},{method:'PERCENT_BPS',value:10001,reason:'r'},{method:'PERCENT_BPS',value:12.5,reason:'r'},{method:'PERCENT_BPS',value:Number.NaN,reason:'r'},
  {method:'PERCENT_BPS',value:100},{method:'PERCENT_BPS',value:100,reason:''},{method:'PERCENT_BPS',value:100,reason:'  '},{method:'PERCENT_BPS',value:100,reason:'x'.repeat(201)},{method:'PERCENT_BPS',value:100,reason:'a\u0000b'},{method:'PERCENTAGE',value:5,reason:'r'},{method:'NONE',value:5}];
 for(const b of bad)assert.throws(()=>validateCommission(b as never),(e:unknown)=>/^COMMISSION_/.test((e as {code?:string}).code??''),JSON.stringify(b));
});
test('recipient: the representative is chosen explicitly (or by default), another arranger needs a name and a valid billing address; same mailbox is detected case-insensitively',()=>{
 assert.equal(resolveRecipient({useContact:true},contact).kind,'CONTACT');assert.equal(resolveRecipient(undefined,contact).email,'rep@example.invalid');
 const a=resolveRecipient({useContact:false,name:' Agency KK ',email:' agency@example.invalid ',locale:'en'},contact);assert.deepEqual([a.kind,a.name,a.email,a.locale],['ARRANGER','Agency KK','agency@example.invalid','en']);
 assert.equal(resolveRecipient({useContact:false,name:'A',email:'a@example.invalid'},contact).locale,'ja','defaults to the representative language');
 for(const bad of [{useContact:false,name:'',email:'a@example.invalid'},{useContact:false,name:'A',email:'nope'},{useContact:false,name:'A',email:'a b@example.invalid'},{useContact:false,name:'A\nB',email:'a@example.invalid'},{useContact:false,name:'A<b>',email:'a@example.invalid'},{useContact:false,name:'A',email:'a@example.invalid',locale:'fr'},{useContact:false,name:'x'.repeat(121),email:'a@example.invalid'},{useContact:false,name:'A',email:'a@'+'x'.repeat(260)+'.com'}])
  assert.throws(()=>resolveRecipient(bad as never,contact),{code:'ARRANGER_INVALID'},JSON.stringify(bad).slice(0,60));
 assert.ok(sameMailbox('A@Example.INVALID ','a@example.invalid'));assert.ok(!sameMailbox('a@example.invalid','b@example.invalid'));
});
test('delivery: the invoice rides on the confirmation only when it can really be produced AND the recipient is the representative; otherwise it is its own notice',()=>{
 const direct=(attach:boolean|undefined)=>buildBilling({...base,...(attach===undefined?{}:{attachToConfirmation:attach})}).delivery;
 assert.equal(direct(true),'WITH_CONFIRMATION');assert.equal(direct(false),'SEPARATE');assert.equal(direct(undefined),'SEPARATE');
 assert.equal(buildBilling({...base,attachToConfirmation:true,arranger:{useContact:false,name:'A',email:'REP@example.invalid'}}).delivery,'WITH_CONFIRMATION','same mailbox: one mail');
 assert.equal(buildBilling({...base,attachToConfirmation:true,arranger:{useContact:false,name:'A',email:'other@example.invalid'}}).delivery,'SEPARATE','another recipient: internal terms never ride on the representative notice');
});
test('the billing snapshot round-trips and anything that does not reconcile is refused',()=>{
 const b=buildBilling({...base,commission:{method:'FIXED_JPY',value:500,reason:'r'}});assert.equal(b.version,BILLING_VERSION);assert.equal(b.invoiceNo,'INV-G-000001');assert.deepEqual(parseBilling(JSON.parse(JSON.stringify(b))),b);
 for(const bad of [null,{},{...b,netJpy:b.netJpy+1},{...b,commissionJpy:b.grossJpy+1,netJpy:-1},{...b,version:'X'},{...b,delivery:'NOW'},{...b,recipient:{...b.recipient,kind:'X'}},{...b,grossJpy:1.5}])assert.throws(()=>parseBilling(bad),{code:'BILLING_INVALID'});
 assert.throws(()=>buildBilling({...base,issuedOn:'29/11/2026'}),{code:'BILLING_INVALID'});
});
test('tax: the tax portion of a tax-inclusive amount is rounded ONCE with the configured mode (NTA 6371); amounts and bounds are checked',()=>{
 assert.equal(taxPortion(81000,1000,'FLOOR'),7363);assert.equal(taxPortion(81000,1000,'ROUND'),7364);assert.equal(taxPortion(81000,1000,'CEIL'),7364);
 assert.equal(taxPortion(1100,1000,'FLOOR'),100);assert.equal(taxPortion(1100,1000,'ROUND'),100);assert.equal(taxPortion(1100,1000,'CEIL'),100,'exact: no rounding drift');
 assert.equal(taxPortion(0,1000,'CEIL'),0);assert.equal(taxPortion(5,0,'FLOOR'),0);assert.equal(taxPortion(1,1000,'ROUND'),0);assert.equal(taxPortion(6,1000,'ROUND'),1);
 for(const rounding of ['FLOOR','ROUND','CEIL'] as const)for(let n=0;n<3000;n+=37){const t=taxPortion(n,1000,rounding);assert.ok(t>=0&&t<=n);}
 assert.throws(()=>taxPortion(-1,1000,'FLOOR'));assert.throws(()=>taxPortion(1.5,1000,'FLOOR'));
});
test('policy and issuer are validated: nothing is defaulted, a registration number is T + 13 digits',()=>{
 assert.deepEqual(validatePolicy({taxRateBps:1000,rounding:'FLOOR',commissionBasis:'NET'}),{taxRateBps:1000,rounding:'FLOOR',commissionBasis:'NET'});
 for(const bad of [null,{},{taxRateBps:1000,rounding:'FLOOR'},{taxRateBps:1000,rounding:'TRUNC',commissionBasis:'NET'},{taxRateBps:10.5,rounding:'FLOOR',commissionBasis:'NET'},{taxRateBps:1000,rounding:'FLOOR',commissionBasis:'BOTH'},{taxRateBps:-1,rounding:'FLOOR',commissionBasis:'GROSS'}])assert.throws(()=>validatePolicy(bad),{code:'INVOICE_POLICY_INVALID'});
 const ok={legalName:'株式会社Ｙｕｇｅ',address:'山形県山形市蔵王温泉９７３－７',registrationNumber:'T8390001017609'};assert.deepEqual(validateIssuer(ok),ok);
 for(const bad of [null,{...ok,registrationNumber:'8390001017609'},{...ok,registrationNumber:'T839000101760'},{...ok,registrationNumber:'T83900010176099'},{...ok,registrationNumber:'t8390001017609'},{...ok,legalName:' '},{...ok,address:''}])assert.throws(()=>validateIssuer(bad),{code:'INVOICE_ISSUER_INVALID'});
});
