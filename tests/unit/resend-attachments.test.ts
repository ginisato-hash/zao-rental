import test from 'node:test';
import assert from 'node:assert/strict';
import {ResendDelivery} from '../../packages/core/src/notification/resend';
import {MAX_ATTACHMENT_BYTES,validAttachments,type NotificationMessage} from '../../packages/core/src/notification/contracts';

const msg=(over:Record<string,unknown>={}):NotificationMessage=>({idempotencyKey:'a'.repeat(64),eventType:'BOOKING_CONFIRMED',recipient:'someone@example.invalid',locale:'ja',subject:'subject',text:'text',...over} as NotificationMessage);
const pdf={filename:'Invoice_G-000001.pdf',contentType:'application/pdf' as const,contentBase64:Buffer.from('%PDF-1.7 synthetic').toString('base64')};
const logo={filename:'salomon-logo.png',contentType:'image/png' as const,contentBase64:Buffer.from('png').toString('base64'),contentId:'salomon-logo'};
const send=async(m:NotificationMessage)=>{let body:Record<string,unknown>|null=null,calls=0;
 const d=new ResendDelivery(async()=>({secret:'re_'+'x'.repeat(32),revoked:false}),async(_u,init)=>{calls++;body=JSON.parse(String(init.body));return new Response(JSON.stringify({id:'msg_1'}),{status:200});});
 const r=await d.send(m,new AbortController().signal);return {r,body:body as Record<string,unknown>|null,calls};};

test('attachments are sent to Resend as base64 content with their MIME type; the inline logo carries its content_id; nothing else is added',async()=>{
 const {r,body}=await send(msg({html:'<img src="cid:salomon-logo">',attachments:[pdf,logo]}));
 assert.equal(r.state,'ACCEPTED');assert.deepEqual(body!.attachments,[{filename:'Invoice_G-000001.pdf',content:pdf.contentBase64,content_type:'application/pdf'},{filename:'salomon-logo.png',content:logo.contentBase64,content_type:'image/png',content_id:'salomon-logo'}]);
 assert.ok(!('cc' in body!)&&!('bcc' in body!)&&!('reply_to' in body!));assert.deepEqual(body!.to,['someone@example.invalid']);
});
test('without attachments the request is exactly what it was before (no attachments key)',async()=>{
 const {body}=await send(msg());assert.ok(!('attachments' in body!));
 const {body:b2}=await send(msg({attachments:[]}));assert.ok(!('attachments' in b2!));
});
test('malformed or oversized attachments are rejected before any network call',async()=>{
 const big=Buffer.alloc(MAX_ATTACHMENT_BYTES+4).toString('base64');
 const bad:unknown[]=[[{...pdf,filename:'../etc/passwd'}],[{...pdf,filename:'a b.pdf'}],[{...pdf,filename:''}],[{...pdf,contentType:'text/html' as never}],[{...pdf,contentBase64:'***'}],[{...pdf,contentBase64:'abc'}],[{...pdf,contentBase64:big}],
  [{...logo,contentId:'bad id'}],[pdf,pdf,pdf,pdf],[{...pdf,filename:'x'.repeat(101)}]];
 for(const attachments of bad){const {r,calls}=await send(msg({attachments}));assert.deepEqual(r,{state:'REJECTED',code:'PERMANENT_REJECT'});assert.equal(calls,0);}
 assert.equal(validAttachments(undefined),true);assert.equal(validAttachments([pdf,logo]),true);
});
