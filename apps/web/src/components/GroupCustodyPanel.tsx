'use client';
import {useRef,useState} from 'react';
import {useStaffLocale} from './staff-locale';
import {PreparationWorkbench} from './PreparationWorkbench';
import {invalidateStaffView} from './StaffSessionBoundary';
import {equipmentLabel,personLabel,shortRef} from './staff-labels';
import {fitBadge} from './fit-copy';
import {poleHandoverOf,type PreparationMember,type PreparationEvidence} from '../../../../packages/contracts/src/preparation';

// Group custody (Issue #47 B4). A confirmed group that is settled on site (usually still unpaid) appears under its group number with
// its parts and members; one part at a time is prepared and handed out through the same physical checks as a booking.
// Returns use the ordinary return reception below (scan the item): received items are labelled with the group number there.
type Member={memberId:string;memberKey:string;ordinal:number;label:string;manualFitRequired:boolean;equipment:{family:string;state:string}[]};
type Overview={groupId:string;groupNumber:string;groupLabel:string;accommodationName?:string|null;status:string;lendable:boolean;memberCount:number;settlement:{paymentMethod:string;status:string;totalJpy:number;receivedJpy:number;outstandingJpy:number};parts:{partId:string;partNo:number;memberCount:number;holdStage:string|null;prepared:boolean;loansOut:number;loansReceived:number;members:Member[]}[]};
type Item={requirement_key:string;asset_id:string|null;pole_id:string|null;family:string;size:string};
type PartView={partId:string;groupId:string;groupNumber:string;groupLabel:string;partNo:number;groupRevision:number;holdVersion:number;holdStage:string;settlement:Overview['settlement'];members:{memberKey:string;label:string;manualFitRequired:boolean}[];manualFitMemberKeys:string[];preparationMembers:PreparationMember[];preparationValid:boolean;poleGuide?:{persons:number;ranges:string[]};items:Item[];preparation:{version:number;fit_evidence?:PreparationEvidence}|null;loans:{id:string;family:string;requirement_key:string;state:string}[];conditions:{pickupStore:string;returnStore:string;members:{key:string;items:{family:string}[]}[]}};
type WearLoan={id:string;family:string;requirement_key:string;quantity:number;returned:number};
type Pending={path:string;body:{requestKey:string;input:unknown}};
export function GroupCustodyPanel({stamp,disabled:outerDisabled,receivingStation}:{stamp:string;disabled:boolean;receivingStation?:string}){
 const locale=useStaffLocale().locale,en=locale==='en',t=(j:string,e:string)=>en?e:j;
 const [number,setNumber]=useState(''),[overview,setOverview]=useState<Overview|null>(null),[part,setPart]=useState<PartView|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const [fit,setFit]=useState<Record<string,{confirmed:boolean;note:string}>>({}),[wearLoans,setWearLoans]=useState<WearLoan[]|null>(null),[wearNote,setWearNote]=useState('');
 // A request that did not finish is retried with the SAME key (idempotent), never with a new one.
 const pending=useRef<Pending|null>(null);
 async function call(path:string,body?:unknown,base='/api/custody'){
  const r=await fetch(base+path,{method:body===undefined?'GET':'POST',cache:'no-store',headers:{'content-type':'application/json','x-zao-session':stamp},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await r.json();if([401,403].includes(r.status)||data.error==='SESSION_CHANGED'){invalidateStaffView();throw Object.assign(new Error('SESSION_CHANGED'),{definite:true});}
  if(!r.ok)throw Object.assign(new Error(data.error),{definite:r.status<500});return data;
 }
 async function run(job:()=>Promise<void>){if(busy)return;setBusy(true);setMessage('');try{await job();}catch(e){const code=(e as Error).message;setMessage(code==='GROUP_CUSTODY_NOT_ACTIVATED'?t('団体の貸出・返却はまだ有効になっていません（データベース側の準備が未完了です）。通常の個別貸出には影響しません。','Group loans and returns are not enabled yet (the database side is not ready). Ordinary rentals are not affected.'):t('拒否：','Refused: ')+code);}finally{setBusy(false);}}
 const find=()=>run(async()=>{setPart(null);setOverview(await call('/group-number/'+encodeURIComponent(number.trim().toUpperCase())) as Overview);});
 const wearLinesOf=(v:PartView)=>v.conditions.members.reduce((n,m)=>n+m.items.filter(i=>i.family==='WEAR_JACKET'||i.family==='WEAR_PANTS').length,0);
 async function loadWear(v:PartView){
  setWearLoans(null);setWearNote('');if(wearLinesOf(v)===0)return;
  try{setWearLoans(await call('/group-loans?partId='+encodeURIComponent(v.partId)+'&store='+encodeURIComponent(v.conditions.pickupStore),undefined,'/api/wear') as WearLoan[]);}
  catch(e){const code=(e as Error).message;setWearNote(code==='GROUP_WEAR_NOT_ACTIVATED'?t('団体のウェア貸出・返却はまだ有効になっていません（データベース側の準備が未完了です）。','Group wear loans and returns are not enabled yet (the database side is not ready).'):t('ウェアの状態を読めませんでした：','Could not read the wear state: ')+code);}
 }
 const open=(id:string)=>run(async()=>{setFit({});const v=await call('/group-part/'+id) as PartView;setPart(v);await loadWear(v);});
 const lendWear=()=>run(async()=>{
  if(!part)return;const input={partId:part.partId,expectedGroupRevision:part.groupRevision,expectedHoldVersion:part.holdVersion,store:part.conditions.pickupStore,reason:'Group wear hand-out'};
  const p=pending.current&&pending.current.path==='/group-checkout'&&JSON.stringify(pending.current.body.input)===JSON.stringify(input)?pending.current:{path:'/group-checkout',body:{requestKey:crypto.randomUUID(),input}};pending.current=p;
  try{await call(p.path,p.body,'/api/wear');pending.current=null;const v=await call('/group-part/'+part.partId) as PartView;setPart(v);await loadWear(v);}
  catch(e){if((e as {definite?:boolean}).definite)pending.current=null;throw e;}
 });
 const mutate=(path:string,input:unknown)=>run(async()=>{
  const p=pending.current&&pending.current.path===path&&JSON.stringify(pending.current.body.input)===JSON.stringify(input)?pending.current:{path,body:{requestKey:crypto.randomUUID(),input}};pending.current=p;
  try{const data=await call(p.path,p.body) as PartView;pending.current=null;setPart(data);setOverview(await call('/group/'+data.groupId) as Overview);}
  catch(e){if((e as {definite?:boolean}).definite)pending.current=null;throw e;}
 });
 const returnPole=(requirementKey:string)=>run(async()=>{if(!part)return;const input={bookingId:null,partId:part.partId,requirementKey,store:receivingStation??part.conditions.returnStore,expectedVersion:part.preparation!.version};
  const p=pending.current&&pending.current.path==='/pole-return'&&JSON.stringify(pending.current.body.input)===JSON.stringify(input)?pending.current:{path:'/pole-return',body:{requestKey:crypto.randomUUID(),input}};pending.current=p;
  try{await call(p.path,p.body);pending.current=null;const v=await call('/group-part/'+part.partId) as PartView;setPart(v);setOverview(await call('/group/'+v.groupId) as Overview);}
  catch(e){if((e as {definite?:boolean}).definite)pending.current=null;throw e;}
 });
 const manual=part?.manualFitMemberKeys??[];
 const fitReady=manual.every(k=>fit[k]?.confirmed&&fit[k]!.note.trim().length>0);
 return <fieldset disabled={outerDisabled||busy} data-testid="group-custody"><legend>{t('団体予約の貸出準備・貸出（団体番号）','Group orders: prepare and hand out (group number)')}</legend>
  <label>{t('団体番号','Group number')}<input value={number} onChange={e=>setNumber(e.target.value)} maxLength={10} placeholder="G-000001"/></label>
  <button onClick={()=>void find()}>{t('団体と内訳を確認','Check the group and its members')}</button>
  {message&&<p role="status">{message}</p>}
  {overview&&<section aria-label={t('団体の内訳','Group breakdown')}>
   <p><strong>{overview.groupNumber}</strong> · {overview.groupLabel} · {overview.memberCount}{t('名','')} {en?'members':''}</p>
   <p className="prep-stay" data-accommodation={overview.accommodationName?'recorded':'not-recorded'}>{t('宿泊施設名','Accommodation')}: {overview.accommodationName||t('未登録','Not recorded')}</p>
   <p>{t('支払い：現地精算 / ','Payment: on site / ')}<strong>{overview.settlement.status==='UNPAID'?t('未精算','Unsettled'):overview.settlement.status==='PAID'?t('精算済み','Settled'):overview.settlement.status==='PARTIALLY_PAID'?t('一部精算','Partly settled'):overview.settlement.status}</strong>{' · '}{overview.settlement.totalJpy.toLocaleString(en?'en-US':'ja-JP')} JPY</p>
   {!overview.lendable&&<p role="alert">{t('この団体はまだ確約されていない、または解除・取消されているため貸出できません。（状態：','This group is not confirmed, or it was released or cancelled, so nothing can be handed out. (Status: ')}{overview.status})</p>}
   {overview.parts.map(p=><article key={p.partId} aria-label={t('パート','Part')+' '+p.partNo}>
    <h3>{t('パート','Part')} {p.partNo} · {p.memberCount}{t('名','')} · {p.prepared?t('準備済み','Prepared'):t('未準備','Not prepared')} · {t('貸出中 ','Out ')}{p.loansOut} · {t('返却済み ','Returned ')}{p.loansReceived}</h3>
    <ul>{p.members.map(m=><li key={m.memberKey}>{m.label||m.memberKey}{m.manualFitRequired&&<> · <strong data-fit="MANUAL_FIT_REQUIRED">{fitBadge('MANUAL_FIT_REQUIRED',!en)}</strong></>}{m.equipment.length>0&&<> · {m.equipment.map(e=>equipmentLabel(e.family,undefined,locale)+' '+e.state).join(' / ')}</>}</li>)}</ul>
    {overview.lendable&&<button onClick={()=>void open(p.partId)}>{t('このパートを開く','Open this part')}</button>}
   </article>)}
  </section>}
  {part&&<section aria-label={t('パートの貸出','Part hand-out')}>
   <p>{part.groupNumber} · {t('パート','Part')} {part.partNo} · {shortRef(part.partId,locale)}</p>
   {manual.length>0&&<div role="group" aria-label={t('店頭での適合確認','In-store fit confirmation')}>
    <p role="note">{t('オンラインで適合を案内できないサイズです。現物を試着して確認した利用者だけ、貸出できます。','These sizes cannot be confirmed online. Only members whose fit was checked on the actual equipment can be handed out.')}</p>
    {manual.map(k=>{const m=part.members.find(x=>x.memberKey===k);return <div key={k}><label><input type="checkbox" checked={!!fit[k]?.confirmed} onChange={e=>setFit(f=>({...f,[k]:{confirmed:e.target.checked,note:f[k]?.note??''}}))}/>{personLabel(k+':X',part.items.map(i=>i.requirement_key),locale)} {m?.label} {t('の適合を現物で確認した','— fit checked on the actual equipment')}</label>
     <label>{t('確認の記録','Record of the check')}<input value={fit[k]?.note??''} maxLength={160} onChange={e=>setFit(f=>({...f,[k]:{confirmed:!!f[k]?.confirmed,note:e.target.value}}))}/></label></div>;})}
   </div>}
   <PreparationWorkbench key={JSON.stringify([part.partId,part.holdVersion,part.preparation?.version,part.items,part.preparationMembers])} members={part.preparationMembers} customerName={part.groupNumber+' '+part.groupLabel} ready={part.preparationValid} {...(part.preparation?.fit_evidence?{evidence:part.preparation.fit_evidence}:{})} disabled={busy||part.loans.length>0||!fitReady}
    onPrepare={fitEvidence=>void mutate('/group-prepare',{partId:part.partId,expectedGroupRevision:part.groupRevision,expectedHoldVersion:part.holdVersion,selections:part.items.map(i=>({requirementKey:i.requirement_key,assetId:i.asset_id,poleId:i.pole_id})),fitEvidence,manualFit:manual.map(k=>({memberKey:k,confirmed:!!fit[k]?.confirmed,note:fit[k]?.note.trim()??''}))})}/>
   {part.poleGuide&&part.poleGuide.persons>0&&<p role="note" data-testid="pole-guide">{t(`ストック：${part.poleGuide.persons}名分（長さの目安 ${part.poleGuide.ranges.join('・')||'—'}cm。身長の67〜70%、子どもは70〜73%）。数量は全店共通で管理し、長さは当日現場で身長に合わせて選びます。目安は予約や在庫の判定に使いません。`,`Poles: ${part.poleGuide.persons} person(s) (guide ${part.poleGuide.ranges.join(', ')||'—'} cm: 67-70% of height, kids 70-73%). Quantity is managed as one shared pool; choose the length on site. The guide is not used for availability.`)}</p>}
   {part.preparation&&part.preparationValid&&(part.items.length>0||(part.poleGuide?.persons??0)>0)&&part.holdStage!=='RENTAL_FIXED'&&part.loans.length===0&&<button onClick={()=>void mutate('/group-checkout',{partId:part.partId,expectedPreparationVersion:part.preparation!.version})}>{t('このパートの道具を貸出','Hand out this part’s equipment')}</button>}
   {poleHandoverOf(part.preparation?.fit_evidence).map(e=><p key={e.key} data-testid="pole-handover">{personLabel(e.key,part.items.map(i=>i.requirement_key),locale)} · {t('ストック','Pole')} · {e.state==='OUT'?t('貸出中','Out'):t('返却済み','Returned')}{e.state==='OUT'&&<button onClick={()=>void returnPole(e.key)}>{t(' 返却を受領',' Receive the return')}</button>}</p>)}
   {part.loans.map(l=><p key={l.id}>{personLabel(l.requirement_key,part.items.map(i=>i.requirement_key),locale)} · {equipmentLabel(l.family,part.items.find(i=>i.requirement_key===l.requirement_key)?.size,locale)} · {l.state}</p>)}
   {wearNote&&<p role="status">{wearNote}</p>}
   {wearLoans&&<section aria-label={t('ウェアの貸出','Wear hand-out')} data-testid="group-wear">
    <p>{t('ウェア（数量管理）：','Wear (quantity pools): ')}{wearLoans.length===0?t('未貸出','not handed out'):t('貸出 ','handed out ')+wearLoans.length+t(' 点 / 未返却 ',' pieces / not returned ')+wearLoans.reduce((n,l)=>n+l.quantity-l.returned,0)}</p>
    {wearLoans.length===0&&part.preparation&&part.preparationValid&&['PREPARATION_FIXED','RENTAL_FIXED'].includes(part.holdStage)&&<button onClick={()=>void lendWear()}>{t('このパートのウェアを貸出','Hand out this part’s wear')}</button>}
    {wearLoans.map(l=><p key={l.id}>{personLabel(l.requirement_key,wearLoans.map(x=>x.requirement_key),locale)} · {equipmentLabel(l.family,undefined,locale)} · {l.returned>=l.quantity?t('返却済み','returned'):t('貸出中','out')}</p>)}
    {wearLoans.length>0&&<p>{t('ウェアの返却は「ウェア数量・貸出返却」画面の団体パートIDに次を入力します：','Receive wear on the wear screen with this group part ID: ')}<code>{part.partId}</code></p>}
   </section>}
   {part.loans.length>0&&<p>{t('返却は下の「実際の返却受領店舗」で用品を読み取ってください。団体番号つきで表示されます。','Receive returns below by scanning the item; received items are shown with the group number.')}</p>}
  </section>}
 </fieldset>;
}
