import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {PDFDocument} from 'pdf-lib';
import {groupFixture} from './fixture';
import {CaptureDelivery} from './capture-delivery';
import {grantGroupNotificationDelta} from '../../scripts/group-notification-role';
import {GroupNotificationWorker,GroupNotificationStatus} from '../../packages/core/src/group/notification-worker';
import {GroupOrderService} from '../../packages/core/src/group/group-service';
import {GroupReadModel,groupReportCsv} from '../../packages/core/src/group/read-model';
import {InvoiceDocuments,loadInvoiceSource} from '../../packages/core/src/group/invoice-data';
import {brandLogoLoader,invoiceAssetsLoader} from '../../packages/core/src/group/invoice-config';
import {halfUpBps} from '../../packages/contracts/src/pricing';

// Isolated real PostgreSQL, synthetic data only. The capture adapter never leaves the process: no real mail is sent. The issuer, the seal and the policy are SYNTHETIC test values.
let stage='setup',count=0;const x=await groupFixture(150);const q=(s:string,p:unknown[]=[])=>x.db.pool.query(s,p);
async function check(name:string,f:()=>Promise<void>){stage=name;await f();count++;console.log('PASS '+name);}
const ORIGIN='http://127.0.0.1:3000';
await grantGroupNotificationDelta(x.db.pool,x.db.identity.database);
const seal=new Uint8Array(await sharp({create:{width:60,height:60,channels:4,background:{r:190,g:30,b:30,alpha:1}}}).png().toBuffer());
const issuer={legalName:'SYNTHETIC ISSUER KK',address:'Synthetic address 1-2-3',registrationNumber:'T0000000000000'};
const policy={taxRateBps:1000,rounding:'FLOOR' as const,commissionBasis:'NET' as const};
const docs=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:invoiceAssetsLoader(seal)});
const brokenDocs=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:async()=>{throw new Error('assets unavailable');}});
const ready=new GroupOrderService(x.groupPool,x.now,()=>docs.ready(),()=>docs.issuance(),()=>docs.sealBytes()),notReady=new GroupOrderService(x.groupPool,x.now,async()=>false);
const mail=new CaptureDelivery();
const worker=new GroupNotificationWorker(x.groupPool,ORIGIN,mail,5000,undefined,docs,brandLogoLoader());
const drain=async(w=worker)=>{let t=0;for(let i=0;i<8;i++){const r=await w.runBatch(50);t+=r.processed;if(!r.processed)break;}return t;};
const numberOf=async(id:string)=>(await q('SELECT group_number n FROM group_orders WHERE id=$1',[id])).rows[0].n as string;
const sentFor=async(id:string,from=0)=>{const n=await numberOf(id);return mail.sent.slice(from).filter(m=>m.subject.includes(n));};
const ob=async(id:string)=>(await q('SELECT o.event_type,o.status,o.attempt_count,o.last_safe_failure_code FROM group_notification_outbox o WHERE o.group_id=$1 ORDER BY o.event_id',[id])).rows as {event_type:string;status:string;attempt_count:number;last_safe_failure_code:string}[];
const soon=(id:string)=>q("UPDATE group_notification_outbox SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE group_id=$1 AND status IN ('RETRYABLE_FAILURE','UNKNOWN')",[id]);
const sha=(b:string)=>createHash('sha256').update(Buffer.from(b,'base64')).digest('hex');
const pdfOf=(m:{attachments?:{filename:string;contentType:string;contentBase64:string}[]})=>m.attachments?.find(a=>a.contentType==='application/pdf');
const confirmWith=async(svc:GroupOrderService,token:string,count:number,billing?:Parameters<GroupOrderService['confirm']>[2]['billing']|undefined,label?:string)=>{
 const g=await x.held(token,count,label);const r=await svc.confirm(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision,...(billing!==undefined?{billing}:{})});return {g,r};
};
const ARRANGER={useContact:false as const,name:'SYNTHETIC Travel Agency KK',email:'arranger@example.invalid',locale:'en' as const};
let sharedDirect:{groupId:string;totalJpy:number;revision:number}|null=null;
try{
 const token=await x.entrance();

 await check('zero commission is the previous behaviour: N = G, settlement unchanged, a billing snapshot is stored, and the confirmation is never held back by the invoice',async()=>{
  const {g,r}=await confirmWith(notReady,token,3,undefined,'SYNTHETIC zero');
  assert.equal(r.commissionJpy,0);assert.equal(r.netJpy,r.totalJpy);assert.equal(r.invoiceDelivery,'SEPARATE','not ready => its own notice');
  const row=(await q("SELECT commission_jpy,billing,total_jpy FROM group_quotes WHERE group_id=$1 AND kind='CONFIRMED'",[g.groupId])).rows[0];
  assert.equal(Number(row.commission_jpy),0);assert.equal(row.billing.netJpy,Number(row.total_jpy));assert.equal(row.billing.version,'GROUP_BILLING_V1');assert.equal(row.billing.recipient.kind,'CONTACT');
  const st=await x.svc.staffDetail(x.admin,g.groupId);assert.equal(st.settlement.totalJpy,r.totalJpy,'settlement against N = G');assert.equal(st.settlement.outstandingJpy,r.totalJpy);
  // The confirmation mail is delivered by a worker WITHOUT any invoice generator; the invoice notice is not sent without its PDF.
  const bare=new GroupNotificationWorker(x.groupPool,ORIGIN,mail);const before=mail.sent.length;await drain(bare);
  const mails=await sentFor(g.groupId,before);assert.ok(mails.some(m=>m.subject.includes('ご予約確定')),'confirmation delivered');
  assert.ok(mails.every(m=>!pdfOf(m)&&!/INV-G/.test(m.text)),'no invoice-bearing mail without a PDF');
  assert.ok(!mails.some(m=>/請求書|Invoice/.test(m.subject)),'the invoice notice was not sent without its attachment');
  const rows=await ob(g.groupId);const inv=rows.find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!;assert.ok(inv&&['RETRYABLE_FAILURE'].includes(inv.status),'the invoice notice waits, retryable');
  for(let i=0;i<3;i++){await soon(g.groupId);await drain(bare);}
  const last=(await ob(g.groupId)).find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!;assert.equal(last.status,'PERMANENT_FAILURE');assert.equal(last.last_safe_failure_code,'RETRY_EXHAUSTED');
  const st2=new GroupNotificationStatus(x.groupPool);
  const att=await st2.needingAttention({subject:x.admin.subject,revision:x.admin.revision},['MOUNTAIN_BASE']);
  assert.ok(att.some(a=>a.groupId===g.groupId&&a.eventType==='GROUP_INVOICE_ISSUED'),'flagged for staff');
  assert.ok(!(await sentFor(g.groupId,before)).some(m=>pdfOf(m)),'still never sent without the attachment');
 });

 await check('direct group, invoice ready: ONE confirmation mail carries the PDF (application/pdf, Invoice_G-number.pdf) and the inline logo; no second notice',async()=>{
  const {g,r}=await confirmWith(ready,token,4,undefined,'SYNTHETIC direct');
  assert.equal(r.invoiceDelivery,'WITH_CONFIRMATION');
  const before=mail.sent.length;await drain();const mails=await sentFor(g.groupId,before);
  assert.equal(mails.filter(m=>m.subject.includes('ご予約確定')).length,1);assert.equal(mails.length,1,'only the confirmation (the older review notice is superseded); no extra invoice mail');
  const c=mails.find(m=>m.subject.includes('ご予約確定'))!;const pdf=pdfOf(c)!;assert.ok(pdf);assert.equal(pdf.filename,`Invoice_${await numberOf(g.groupId)}.pdf`);
  const bytes=Buffer.from(pdf.contentBase64,'base64');assert.equal(bytes.subarray(0,5).toString(),'%PDF-');assert.ok((await PDFDocument.load(bytes)).getPageCount()>=1);
  assert.ok(c.attachments!.some(a=>a.contentType==='image/png'&&a.contentId==='salomon-logo'),'the name part is the inline official logo');assert.ok(c.html!.includes('cid:salomon-logo'));
  assert.ok(c.text.includes('INV-'+await numberOf(g.groupId))&&c.text.includes('請求書（PDF）を添付'));
  assert.ok(!(await ob(g.groupId)).some(o=>o.event_type==='GROUP_INVOICE_ISSUED'),'no separate invoice notice for a representative-billed direct group');
  sharedDirect={groupId:g.groupId,totalJpy:r.totalJpy,revision:r.revision};
 });

 await check('arranger commission 10%: C from G (half-up), N = G - C, the arranger gets its OWN invoice notice, the representative notice carries no commission or net amount',async()=>{
  const {g,r}=await confirmWith(ready,token,5,{commission:{method:'PERCENT_BPS',value:1000,reason:'SYNTHETIC agency margin'},arranger:ARRANGER},'SYNTHETIC arranger');
  const C=halfUpBps(r.totalJpy,1000);assert.equal(r.commissionJpy,C);assert.equal(r.netJpy,r.totalJpy-C);assert.equal(r.invoiceDelivery,'SEPARATE');
  const before=mail.sent.length;await drain();const mails=await sentFor(g.groupId,before);
  const rep=mails.find(m=>m.subject.includes('ご予約確定'))!,inv=mails.find(m=>/Invoice/.test(m.subject))!;
  assert.equal(rep.recipient,'synthetic-rep@example.invalid');assert.ok(!pdfOf(rep),'the representative notice has no invoice');assert.ok(!/ommission|コミッション/.test(rep.text+rep.html+rep.subject));assert.ok(!rep.text.includes(String(r.netJpy.toLocaleString('en-US')))||r.netJpy===r.totalJpy);
  assert.equal(inv.recipient,'arranger@example.invalid');assert.equal(inv.locale,'en','in the arranger\'s language');assert.ok(pdfOf(inv));assert.ok(inv.text.includes('¥'+r.netJpy.toLocaleString('en-US')));assert.ok(!/ommission/.test(inv.text+inv.html),'internal terms stay in the PDF');
  const src=(await loadInvoiceSource(x.db.pool,g.groupId))!;assert.equal(src.billing.commissionJpy,C);assert.equal(src.billing.recipient.email,'arranger@example.invalid');
  const doc=await docs.render(src,'en');assert.equal(doc.model.netJpy,r.netJpy);assert.equal(doc.model.commission.amountJpy,C);assert.equal(doc.model.grossJpy,r.totalJpy);
  assert.equal(sha(pdfOf(inv)!.contentBase64),createHash('sha256').update(doc.bytes).digest('hex'),'the mailed PDF is exactly the snapshot rendering');
  // settlement against N: a receipt above N (but within G) is refused by the database guard
  await assert.rejects(x.svc.recordReceipt(x.admin,g.groupId,{requestKey:randomUUID(),amountJpy:r.netJpy+1,method:'CASH',receivedAt:new Date().toISOString()}),(e:unknown)=>(e as {code?:string}).code==='GROUP_OVERPAYMENT');
  const part=Math.floor(r.netJpy/2);const a=await x.svc.recordReceipt(x.admin,g.groupId,{requestKey:randomUUID(),amountJpy:part,method:'CASH',receivedAt:new Date().toISOString()});
  assert.equal(a.settlement.status,'PARTIALLY_PAID');assert.equal(a.settlement.outstandingJpy,r.netJpy-part);assert.equal(a.settlement.totalJpy,r.netJpy);
  const b=await x.svc.recordReceipt(x.admin,g.groupId,{requestKey:randomUUID(),amountJpy:r.netJpy-part,method:'CARD_AT_COUNTER',receivedAt:new Date().toISOString()});assert.equal(b.settlement.status,'PAID');assert.equal(b.settlement.outstandingJpy,0);
  // The representative's own view never reveals another arranger's net: settlement reads against G (no commission), while staff see N.
  const ownerView=await x.svc.get(g.owner,g.groupId),staffView=await x.svc.staffDetail(x.admin,g.groupId);
  assert.equal(ownerView.settlement.totalJpy,r.totalJpy,'the representative sees G, not N');assert.equal(staffView.settlement.totalJpy,r.netJpy,'staff see N');
  assert.ok(!JSON.stringify(ownerView).includes('commission')&&!JSON.stringify(ownerView).includes('netJpy')&&!JSON.stringify(ownerView).includes('agency@example.invalid'),'no commission, net or arranger address in the representative view');
  // the report shows G, discounts-after total, commission, net, received and outstanding separately and never double-counts
  const rm=new GroupReadModel(x.groupPool);const rep2=await rm.report(x.admin,{stores:['MOUNTAIN_BASE'],from:'2035-02-01',to:'2035-02-28'});
  const row=rep2.rows.find(w=>w.groupId===g.groupId)!;assert.deepEqual([row.confirmedJpy,row.commissionJpy,row.netJpy,row.receivedJpy,row.outstandingJpy],[r.totalJpy,C,r.netJpy,r.netJpy,0]);
  const csv=groupReportCsv(rep2,'en');assert.ok(csv.includes('Arranger commission')&&csv.includes('Amount invoiced'));assert.ok(groupReportCsv(rep2,'ja').includes('手配者コミッション'));
 });

 await check('fixed-yen commission, same mailbox as the representative (case-insensitive): ONE mail with the invoice, no duplicate to the same address',async()=>{
  const {g,r}=await confirmWith(ready,token,2,{commission:{method:'FIXED_JPY',value:1000,reason:'SYNTHETIC fixed'},arranger:{useContact:false,name:'SYNTHETIC Rep Company',email:'SYNTHETIC-REP@example.invalid',locale:'ja'}},'SYNTHETIC samebox');
  assert.equal(r.commissionJpy,1000);assert.equal(r.invoiceDelivery,'WITH_CONFIRMATION');
  // The representative IS the billing recipient here, so the representative's own view reads against N (the customer screen shows the amount invoiced).
  const own=await x.svc.get(g.owner,g.groupId);assert.equal(own.settlement.totalJpy,r.netJpy);assert.equal(own.group.confirmedTotalJpy,r.totalJpy);assert.notEqual(own.settlement.totalJpy,own.group.confirmedTotalJpy);
  const before=mail.sent.length;await drain();const mails=await sentFor(g.groupId,before);
  assert.equal(mails.length,1,'a single mail to that address');assert.ok(pdfOf(mails.find(m=>m.subject.includes('ご予約確定'))!));assert.ok(!(await ob(g.groupId)).some(o=>o.event_type==='GROUP_INVOICE_ISSUED'));
 });

 await check('commission validation: over G, bad method/value/reason/recipient are refused before anything is written; a refused confirmation leaves the group held',async()=>{
  const g=await x.held(token,2,'SYNTHETIC invalid');
  const bad:[Parameters<GroupOrderService['confirm']>[2]['billing'],string][]=[
   [{commission:{method:'FIXED_JPY',value:50_000_000,reason:'x'}},'COMMISSION_EXCEEDS_TOTAL'],[{commission:{method:'PERCENT_BPS',value:10001,reason:'x'}},'COMMISSION_INVALID'],[{commission:{method:'PERCENT_BPS',value:0,reason:'x'}},'COMMISSION_INVALID'],
   [{commission:{method:'FIXED_JPY',value:1.5,reason:'x'}},'COMMISSION_INVALID'],[{commission:{method:'FIXED_JPY',value:100,reason:'  '}},'COMMISSION_REASON_REQUIRED'],
   [{arranger:{useContact:false,name:'',email:'a@example.invalid'}},'ARRANGER_INVALID'],[{arranger:{useContact:false,name:'N',email:'not-an-email'}},'ARRANGER_INVALID'],[{arranger:{useContact:false,name:'N\r\nBcc: x',email:'a@example.invalid'}},'ARRANGER_INVALID'],
  ];
  for(const [billing,code] of bad)await assert.rejects(ready.confirm(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision,billing:billing??null}),(e:unknown)=>(e as {code?:string}).code===code||(console.error('wanted',code,'got',(e as {code?:string}).code),false));
  assert.equal((await q('SELECT status FROM group_orders WHERE id=$1',[g.groupId])).rows[0].status,'REVIEW_HELD');assert.equal(Number((await q("SELECT count(*) n FROM group_quotes WHERE group_id=$1 AND kind='CONFIRMED'",[g.groupId])).rows[0].n),0);
  const pv=await ready.previewAdjustments(x.admin,g.groupId,[],{commission:{method:'PERCENT_BPS',value:500,reason:'SYNTHETIC preview'},arranger:ARRANGER});
  assert.equal(pv.billing.grossJpy,pv.totalJpy);assert.equal(pv.billing.commissionJpy,halfUpBps(pv.totalJpy,500));assert.equal(pv.billing.netJpy,pv.totalJpy-pv.billing.commissionJpy);assert.equal(pv.billing.recipient.kind,'ARRANGER');
  assert.equal((await q('SELECT status FROM group_orders WHERE id=$1',[g.groupId])).rows[0].status,'REVIEW_HELD','a preview writes nothing');
  await x.svc.release(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision,reason:'SYNTHETIC cleanup'});await drain();
 });

 await check('the billing snapshot is immutable and reconciles in the database: no update, no commission above the total, no snapshot that disagrees with its row',async()=>{
  const gid=sharedDirect!.groupId;
  await assert.rejects(q("UPDATE group_quotes SET commission_jpy=1 WHERE group_id=$1 AND kind='CONFIRMED'",[gid]),/GROUP_APPEND_ONLY/);
  await assert.rejects(q("UPDATE group_quotes SET billing=NULL WHERE group_id=$1 AND kind='CONFIRMED'",[gid]),/GROUP_APPEND_ONLY/);
  const row=(await q("SELECT * FROM group_quotes WHERE group_id=$1 AND kind='CONFIRMED'",[gid])).rows[0];
  const insert=async(over:Record<string,unknown>)=>{const c=await x.groupPool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('zao.group_op','on',true),set_config('zao.actor','synthetic',true)");
   const v={...row,id:randomUUID(),version:99,digest:randomUUID(),...over};
   await c.query('INSERT INTO group_quotes(id,group_id,version,kind,group_revision,price_book_id,activation_id,lines,adjustments,subtotal_jpy,bundle_discount_jpy,member_discount_jpy,group_discount_jpy,total_jpy,items_digest,digest,no_charge_confirmed,created_by,commission_jpy,billing) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)',
    [v.id,v.group_id,v.version,v.kind,v.group_revision,v.price_book_id,v.activation_id,JSON.stringify(v.lines),JSON.stringify(v.adjustments),v.subtotal_jpy,v.bundle_discount_jpy,v.member_discount_jpy,v.group_discount_jpy,v.total_jpy,v.items_digest,v.digest,v.no_charge_confirmed,v.created_by,v.commission_jpy,v.billing===null?null:JSON.stringify(v.billing)]);
   await c.query('ROLLBACK');}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}};
  await assert.rejects(insert({commission_jpy:Number(row.total_jpy)+1}),/group_quotes_commission_bound|group_quotes_billing_reconciles/);
  await assert.rejects(insert({commission_jpy:5}),/group_quotes_billing_reconciles/,'a commission without its snapshot');
  await assert.rejects(insert({billing:{...row.billing,netJpy:1}}),/group_quotes_billing_reconciles/,'a snapshot whose N is not G - C');
  await assert.rejects(insert({kind:'ESTIMATE'}),/group_quotes_billing_reconciles/,'only a CONFIRMED quote carries billing');
 });

 await check('re-send: a new invoice notice from the SAME snapshot (byte-identical PDF, same number); the older notice is superseded; the confirmation is untouched; idempotent per request key',async()=>{
  const gid=sharedDirect!.groupId;const before=mail.sent.length;
  const key=randomUUID();const a=await ready.resendInvoice(x.admin,gid,{requestKey:key});const again=await ready.resendInvoice(x.admin,gid,{requestKey:key});assert.equal(again.replayed,true);assert.equal(a.resend,1);
  await drain();let mails=await sentFor(gid,before);const first=mails.filter(m=>/請求書|Invoice/.test(m.subject));assert.equal(first.length,1,'one invoice mail');
  const original=pdfOf((await sentFor(gid)).find(m=>m.subject.includes('ご予約確定'))!)!;assert.equal(pdfOf(first[0]!)!.contentBase64,original.contentBase64,'same snapshot, byte-identical PDF');
  assert.equal(first[0]!.recipient,'synthetic-rep@example.invalid');
  const b=await ready.resendInvoice(x.admin,gid,{requestKey:randomUUID()});assert.equal(b.resend,2);await drain();
  mails=await sentFor(gid,before);assert.equal(mails.filter(m=>/請求書|Invoice/.test(m.subject)).length,2);
  assert.equal((await ob(gid)).filter(o=>o.event_type==='GROUP_CONFIRMED')[0]!.status,'SENT');
  await assert.rejects(ready.resendInvoice(x.admin,(await x.held(token,2,'SYNTHETIC not confirmed')).groupId,{requestKey:randomUUID()}),(e:unknown)=>(e as {code?:string}).code==='INVALID_STATE');
 });

 await check('a pending invoice notice of a group that is cancelled is suppressed, never delivered late',async()=>{
  const {g,r}=await confirmWith(ready,token,2,{commission:{method:'FIXED_JPY',value:500,reason:'SYNTHETIC cancel'},arranger:ARRANGER},'SYNTHETIC cancelled');
  await x.svc.cancelConfirmed(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:r.revision,reason:'SYNTHETIC cancel'});
  const before=mail.sent.length;await drain();const mails=await sentFor(g.groupId,before);
  assert.ok(!mails.some(m=>/Invoice|請求書/.test(m.subject)),'no invoice for a cancelled group');assert.ok(mails.some(m=>m.subject.includes('取り消し')||/Cancelled/.test(m.subject)));
  const inv=(await ob(g.groupId)).find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!;assert.equal(inv.status,'SUPPRESSED');
 });

 await check('PDF generation failure is never "sent without attachment": retried, then flagged; the booking stays confirmed',async()=>{
  const {g}=await confirmWith(ready,token,2,{arranger:ARRANGER},'SYNTHETIC pdf failure');
  const broken=new GroupNotificationWorker(x.groupPool,ORIGIN,mail,5000,undefined,brokenDocs,brandLogoLoader());const before=mail.sent.length;
  await drain(broken);for(let i=0;i<3;i++){await soon(g.groupId);await drain(broken);}
  const mails=await sentFor(g.groupId,before);assert.ok(!mails.some(m=>/Invoice|請求書/.test(m.subject)&&true),'no invoice mail without the PDF');
  const inv=(await ob(g.groupId)).find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!;assert.equal(inv.status,'PERMANENT_FAILURE');assert.equal(inv.last_safe_failure_code,'RETRY_EXHAUSTED');
  assert.equal((await q('SELECT status FROM group_orders WHERE id=$1',[g.groupId])).rows[0].status,'CONFIRMED');
  // after the assets are available again, a re-send delivers it (new notice, same snapshot)
  const ok=await ready.resendInvoice(x.admin,g.groupId,{requestKey:randomUUID()});await drain();
  assert.ok((await sentFor(g.groupId,before)).some(m=>/Invoice/.test(m.subject)&&pdfOf(m)),'delivered after recovery');assert.equal(ok.resend,1);
 });

 await check('the confirmation is never held back by the invoice: if the PDF cannot be produced at send time the confirmation goes out WITHOUT invoice rows or PDF, is flagged for staff, and a re-send delivers the invoice later',async()=>{
  const {g,r}=await confirmWith(ready,token,2,undefined,'SYNTHETIC withheld');assert.equal(r.invoiceDelivery,'WITH_CONFIRMATION');
  const broken=new GroupNotificationWorker(x.groupPool,ORIGIN,mail,5000,undefined,brokenDocs,brandLogoLoader());const before=mail.sent.length;await drain(broken);
  const mails=await sentFor(g.groupId,before);const c=mails.find(m=>m.subject.includes('ご予約確定'))!;assert.ok(c,'the confirmation was delivered');
  assert.ok(!pdfOf(c)&&!/INV-G|請求書/.test(c.text),'no PDF and no invoice wording when no invoice was attached');
  const row=(await ob(g.groupId)).find(o=>o.event_type==='GROUP_CONFIRMED')!;assert.equal(row.status,'SENT');assert.equal(row.last_safe_failure_code,'TEMPLATE_UNAVAILABLE','recorded as sent WITHOUT an invoice, never as an invoice sent');
  const att=await new GroupNotificationStatus(x.groupPool).needingAttention({subject:x.admin.subject,revision:x.admin.revision},['MOUNTAIN_BASE']);
  assert.ok(att.some(a=>a.groupId===g.groupId&&a.eventType==='GROUP_CONFIRMED'&&a.status==='SENT'),'flagged for staff');
  await ready.resendInvoice(x.admin,g.groupId,{requestKey:randomUUID()});await drain();
  assert.ok((await sentFor(g.groupId,before)).some(m=>/請求書|Invoice/.test(m.subject)&&pdfOf(m)),'the re-send delivers the invoice with its PDF');
 });

 await check('a slow PDF render fails the attempt inside the lease instead of outliving it: bounded, retried, never sent without the PDF',async()=>{
  const {g}=await confirmWith(ready,token,2,{arranger:ARRANGER},'SYNTHETIC slow render');
  const slow=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:()=>new Promise(()=>{})});
  const w=new GroupNotificationWorker(x.groupPool,ORIGIN,mail,5000,undefined,slow,brandLogoLoader(),150);const before=mail.sent.length;const t0=Date.now();
  await drain(w);assert.ok(Date.now()-t0<20000,'bounded');
  assert.ok(!(await sentFor(g.groupId,before)).some(m=>/Invoice|請求書/.test(m.subject)),'nothing sent without the PDF');
  assert.equal((await ob(g.groupId)).find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!.status,'RETRYABLE_FAILURE');
 });

 await check('the invoice is frozen at issuance: a later change of the protected tax policy or issuer never alters it; an invoice confirmed without a real issuance has none',async()=>{
  const {g,r}=await confirmWith(ready,token,3,{commission:{method:'PERCENT_BPS',value:1000,reason:'SYNTHETIC frozen'},arranger:ARRANGER},'SYNTHETIC frozen');
  const row=(await q("SELECT billing FROM group_quotes WHERE group_id=$1 AND kind='CONFIRMED'",[g.groupId])).rows[0].billing;
  assert.deepEqual(row.issuance.policy,policy);assert.equal(row.issuance.issuer.registrationNumber,issuer.registrationNumber);assert.match(row.issuance.sealSha256,/^[0-9a-f]{64}$/);assert.ok(Date.parse(row.issuance.issuedAt)>0,'real first-issue instant');
  const src=(await loadInvoiceSource(x.db.pool,g.groupId))!;
  const later=new InvoiceDocuments({mode:'OFFICIAL',issuer:{...issuer,legalName:'CHANGED LATER KK',registrationNumber:'T9999999999999'},policy:{taxRateBps:800,rounding:'CEIL',commissionBasis:'GROSS'},assets:invoiceAssetsLoader(seal)});
  const a=await docs.render(src,'en'),b=await later.render(src,'en');
  assert.equal(createHash('sha256').update(a.bytes).digest('hex'),createHash('sha256').update(b.bytes).digest('hex'),'re-rendering under changed settings gives the same invoice');
  assert.deepEqual([b.model.tax!.rateBps,b.model.tax!.basis,b.model.tax!.rounding,b.model.issuer!.legalName],[1000,'NET','FLOOR',issuer.legalName]);assert.equal(b.model.issuedOn,src.billing.issuedOn);assert.equal(b.model.netJpy,r.netJpy);
  // not ready at confirmation (no real issuance possible): nothing is frozen and the snapshot says so
  const {g:g2}=await confirmWith(notReady,token,2,undefined,'SYNTHETIC no issuance');
  assert.equal((await q("SELECT billing->'issuance' i FROM group_quotes WHERE group_id=$1 AND kind='CONFIRMED'",[g2.groupId])).rows[0].i,null);
 });

 await check('a late first issuance is persisted once and the issued invoice never changes: settings change, seal rotation and concurrent renders give the same PDF (TD #7260575509)',async()=>{
  const seal2=new Uint8Array(await sharp({create:{width:60,height:60,channels:4,background:{r:20,g:20,b:200,alpha:1}}}).png().toBuffer());
  const hash=(b:Uint8Array)=>createHash('sha256').update(b).digest('hex');
  const count=async(id:string,t:string)=>Number((await q('SELECT count(*) n FROM group_events WHERE group_id=$1 AND event_type=$2',[id,t])).rows[0].n);
  // confirmed while nothing could be issued; the settings arrive later
  const {g}=await confirmWith(notReady,token,2,{arranger:ARRANGER},'SYNTHETIC late issuance');
  assert.equal(await count(g.groupId,'GROUP_INVOICE_FROZEN'),0,'nothing is frozen before a real issuance');
  const first=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:invoiceAssetsLoader(seal),pool:x.groupPool});
  const src0=(await loadInvoiceSource(x.db.pool,g.groupId))!;
  const [a,b,c]=await Promise.all([first.render(src0,'en'),first.render(src0,'en'),first.render(src0,'ja')]);
  assert.equal(await count(g.groupId,'GROUP_INVOICE_FROZEN'),1,'concurrent first renders converge on ONE durable record');
  assert.equal(await count(g.groupId,'GROUP_INVOICE_SEAL'),1,'one stored seal copy');
  assert.equal(hash(a.bytes),hash(b.bytes));assert.ok(c.bytes.length>0);
  const ev=(await q("SELECT payload,occurred_at FROM group_events WHERE group_id=$1 AND event_type='GROUP_INVOICE_FROZEN'",[g.groupId])).rows[0];
  assert.deepEqual(ev.payload.issuance.policy,policy);assert.equal(ev.payload.issuance.issuer.registrationNumber,issuer.registrationNumber);assert.match(ev.payload.issuedOn,/^\d{4}-\d{2}-\d{2}$/);assert.ok(Math.abs(Date.parse(ev.payload.issuance.issuedAt)-ev.occurred_at.getTime())<60000,'the real first-issue instant');
  // later: other settings AND a rotated seal; the stored record and the stored seal copy win
  const later=new InvoiceDocuments({mode:'OFFICIAL',issuer:{...issuer,legalName:'CHANGED LATER KK',registrationNumber:'T9999999999999'},policy:{taxRateBps:800,rounding:'CEIL',commissionBasis:'GROSS'},assets:invoiceAssetsLoader(seal2),pool:x.groupPool});
  const src1=(await loadInvoiceSource(x.db.pool,g.groupId))!;
  assert.equal(src1.billing.issuedOn,ev.payload.issuedOn,'the real issue date is the stored one');assert.equal(src1.billing.issuance!.sealSha256,hash(seal));
  const d=await later.render(src1,'en');
  assert.equal(hash(d.bytes),hash(a.bytes),'after a seal rotation and a settings change the issued PDF is byte-identical');
  assert.equal(await count(g.groupId,'GROUP_INVOICE_FROZEN'),1);assert.equal(await count(g.groupId,'GROUP_INVOICE_SEAL'),1,'no second copy for the rotated seal of an issued invoice');
  // without a stored copy the issued invoice is refused, never re-stamped
  const bare=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:invoiceAssetsLoader(seal2)});
  await assert.rejects(bare.render(src1,'en'),(e:unknown)=>(e as {code?:string}).code==='INVOICE_SEAL_CHANGED');
  // the internal records are not part of the staff timeline
  const st=await x.svc.staffDetail(x.admin,g.groupId);assert.ok(!(st.events as {event_type:string}[]).some(e=>/^GROUP_INVOICE_(FROZEN|SEAL)$/.test(e.event_type)),'internal records are not listed');
  // a group frozen AT confirmation keeps a seal copy as well, and survives the rotation
  const {g:g2}=await confirmWith(ready,token,2,{arranger:ARRANGER},'SYNTHETIC confirm-time seal');
  assert.equal(await count(g2.groupId,'GROUP_INVOICE_SEAL'),1,'the confirmation keeps a copy of the seal it froze');
  const s2=(await loadInvoiceSource(x.db.pool,g2.groupId))!;
  const before=await first.render(s2,'en'),after=await later.render(s2,'en');
  assert.equal(hash(before.bytes),hash(after.bytes),'confirm-time issuance also survives a seal rotation');
 });

 await check('a failed first PDF render never counts as an issuance: nothing is frozen, and the first SUCCESS fixes its own settings, date and seal once (TD #7267005112)',async()=>{
  const count=async(id:string,t:string)=>Number((await q('SELECT count(*) n FROM group_events WHERE group_id=$1 AND event_type=$2',[id,t])).rows[0].n);
  const {g}=await confirmWith(notReady,token,2,{arranger:ARRANGER},'SYNTHETIC failed first render');
  const src=(await loadInvoiceSource(x.db.pool,g.groupId))!;
  // a seal that is not a valid PNG: the generator rejects it while drawing, AFTER the settings were read
  const garbage=new Uint8Array(Buffer.from('this is not a png image at all'));
  const broken=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:invoiceAssetsLoader(garbage),pool:x.groupPool});
  await assert.rejects(broken.render(src,'en'));
  assert.equal(await count(g.groupId,'GROUP_INVOICE_FROZEN'),0,'a render that failed froze nothing');assert.equal(await count(g.groupId,'GROUP_INVOICE_SEAL'),0,'and kept no seal');
  assert.equal((await loadInvoiceSource(x.db.pool,g.groupId))!.billing.issuance,undefined,'the group is still unissued');
  // the later, working generator (other policy, other seal) makes the FIRST issuance and only it is fixed
  const good=new InvoiceDocuments({mode:'OFFICIAL',issuer:{...issuer,legalName:'FIRST SUCCESS KK'},policy:{taxRateBps:800,rounding:'ROUND',commissionBasis:'NET'},assets:invoiceAssetsLoader(seal),pool:x.groupPool});
  const [a,b]=await Promise.all([good.render(src,'en'),good.render(src,'en')]);
  assert.equal(await count(g.groupId,'GROUP_INVOICE_FROZEN'),1,'one first issuance, concurrent successes converge');assert.equal(createHash('sha256').update(a.bytes).digest('hex'),createHash('sha256').update(b.bytes).digest('hex'));
  const ev=(await q("SELECT payload FROM group_events WHERE group_id=$1 AND event_type='GROUP_INVOICE_FROZEN'",[g.groupId])).rows[0].payload;
  assert.equal(ev.issuance.issuer.legalName,'FIRST SUCCESS KK');assert.equal(ev.issuance.policy.taxRateBps,800);assert.equal(ev.issuance.sealSha256,createHash('sha256').update(seal).digest('hex'),'the seal of the first SUCCESS, not of the failed attempt');
  assert.equal(a.model.tax!.rateBps,800);assert.equal(a.model.issuer!.legalName,'FIRST SUCCESS KK');
  // a third generator with yet other settings reproduces the fixed first issuance
  const other=new InvoiceDocuments({mode:'OFFICIAL',issuer,policy,assets:invoiceAssetsLoader(seal),pool:x.groupPool});
  const c=await other.render((await loadInvoiceSource(x.db.pool,g.groupId))!,'en');assert.equal(createHash('sha256').update(c.bytes).digest('hex'),createHash('sha256').update(a.bytes).digest('hex'));
 });

 await check('re-send is refused while an invoice notice is being sent or its outcome is unknown (never a second, differently keyed mail), and works once it has settled',async()=>{
  await drain();// other groups' backlog must not consume the scripted results below
  const {g}=await confirmWith(ready,token,2,{arranger:ARRANGER},'SYNTHETIC unknown resend');
  mail.script.push({state:'ACCEPTED',providerMessageId:'msg_confirmation_ok'},'LOST_AFTER_ACCEPT');const before=mail.sent.length;await drain();
  const inv=(await ob(g.groupId)).find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!;assert.equal(inv.status,'UNKNOWN','accepted-but-lost: the outcome is unknown');
  await assert.rejects(ready.resendInvoice(x.admin,g.groupId,{requestKey:randomUUID()}),(e:unknown)=>(e as {code?:string}).code==='INVOICE_DELIVERY_IN_PROGRESS');
  assert.equal(mail.sent.length-before,2,'no extra mail was sent');
  await soon(g.groupId);await drain();// lookup finds the accepted message: SENT
  assert.equal((await ob(g.groupId)).find(o=>o.event_type==='GROUP_INVOICE_ISSUED')!.status,'SENT');
  assert.equal((await ready.resendInvoice(x.admin,g.groupId,{requestKey:randomUUID()})).resend,1,'allowed once settled');
 });

 await check('ordinary booking tables are untouched by commission/invoice work',async()=>{
  for(const t of ['rental_bookings','rental_payment_attempts','rental_provider_events']){const r=await q('SELECT to_regclass($1) r',[t]);if(r.rows[0].r)assert.equal(Number((await q(`SELECT count(*) n FROM ${t}`)).rows[0].n),0,t);}
 });
 console.log(`Group invoice: ${count} checks passed.`);
}catch(e){console.error('GROUP_INVOICE_FAILED',stage);throw e;}finally{await x.close();}
