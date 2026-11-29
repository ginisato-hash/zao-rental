import {PDFDocument,PDFFont,PDFPage,BlendMode,degrees,rgb} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import subsetFont from 'subset-font';
import {GroupError} from '../../../contracts/src/group-order';
import {validateIssuer,type InvoiceModel} from '../../../contracts/src/group-invoice';

/** Server-side A4 invoice PDF for a confirmed group (Issue #47, TD #7256373251 / #7256427617).
 * Pure function of the invoice model + assets: no clock, no randomness (document dates come from the issue date), so the SAME confirmed snapshot always yields the SAME bytes
 * (re-download / re-send of one invoice number is byte-identical). Japanese text is rendered with an embedded Noto Sans JP subset; the SALOMON name part is the official logo image.
 * OFFICIAL: needs the verified issuer (name, address, T-number), the tax policy result and the seal; anything missing fails closed (a real invoice is never rendered half-configured).
 * TEST: synthetic content with a diagonal TEST mark; it can never be mistaken for an issued invoice. */
export type InvoiceAssets={fontRegular:Uint8Array;fontBold:Uint8Array;logoPng:Uint8Array;sealPng?:Uint8Array|null};
export type InvoiceMode='OFFICIAL'|'TEST';
const A4:[number,number]=[595.28,841.89],M=42,BOTTOM=64;
const ink=rgb(0.07,0.07,0.07),gray=rgb(0.42,0.42,0.42),line=rgb(0.78,0.78,0.78),soft=rgb(0.955,0.955,0.95);
const yen=(n:number)=>'¥'+n.toLocaleString('en-US');
const neg=(n:number)=>'−'+yen(n);
const dateJa=(d:string)=>{const [y,m,day]=d.split('-');return `${y}年${Number(m)}月${Number(day)}日`;};

const T={
 ja:{title:'請求書',billTo:'請求先',invoiceNo:'請求書番号',issueDate:'発行日（取引年月日）',group:'団体予約番号',period:'ご利用期間',stations:'受取・返却店舗',people:'人数',payment:'お支払い',paymentValue:'現地精算',
  colItem:'用品',colDuration:'期間',colQty:'数量',colUnit:'単価（税込）',colAmount:'金額（税込）',cont:'（続き）',
  subtotal:'用品代金合計（税込）',bundle:'ウェア同時利用割引',member:'個別割引',groupDisc:'団体割引',gross:'団体合計（税込）',commission:'手配者コミッション',fixed:'固定金額',
  total:'ご請求額（税込・JPY）',taxTitle:'消費税額等（適用税率ごと）',taxRate:'適用税率',taxIncl:'税込対価の額',taxExcl:'税抜対価の額',taxAmt:'消費税額等',
  basisNet:'税込対価はコミッション控除後の請求額です。',basisGross:'税込対価は団体合計です。手配者コミッションは対価の減額ではなく、請求額からの別途控除です。',
  issuer:'発行者',regNo:'適格請求書発行事業者登録番号',page:(a:number,b:number)=>`${a} / ${b}`,
  note:'本請求書は、確約時に保存された不変の確約内容に基づいて作成されています。',test:'TEST – 正式な請求書ではありません',nonOfficial:'参加者の身体情報・認証情報は記載していません。'},
 en:{title:'INVOICE',billTo:'BILL TO',invoiceNo:'INVOICE NO.',issueDate:'ISSUE DATE (TRANSACTION DATE)',group:'GROUP BOOKING',period:'Rental period',stations:'Pickup / return station',people:'People',payment:'Payment',paymentValue:'On site',
  colItem:'Rental equipment',colDuration:'Duration',colQty:'Qty',colUnit:'Unit price (tax incl.)',colAmount:'Amount (tax incl.)',cont:'(continued)',
  subtotal:'Rental equipment (tax incl.)',bundle:'Wear bundle discount',member:'Individual discount',groupDisc:'Group discount',gross:'Group total (tax incl.)',commission:'Arranger commission',fixed:'fixed',
  total:'TOTAL DUE (JPY)',taxTitle:'Consumption tax by applicable rate',taxRate:'Applicable rate',taxIncl:'Consideration (tax incl.)',taxExcl:'Consideration (excl. tax)',taxAmt:'Consumption tax',
  basisNet:'The consideration is the invoiced amount after the arranger commission.',basisGross:'The consideration is the group total; the arranger commission is a separate deduction from the amount due, not a reduction of the consideration.',
  issuer:'ISSUER',regNo:'Qualified invoice issuer registration no.',page:(a:number,b:number)=>`${a} / ${b}`,
  note:'This invoice is based on the immutable booking details saved at confirmation.',test:'TEST – NOT A VALID INVOICE',nonOfficial:'No participant body data or authentication information is included.'},
} as const;

function wrap(text:string,font:PDFFont,size:number,maxWidth:number):string[]{
 const out:string[]=[];
 for(const para of text.split('\n')){
  let cur='';
  // Break at spaces for Latin text and at any character for CJK runs.
  const tokens=para.match(/[　-鿿＀-￯]|[^\s　-鿿＀-￯]+\s*|\s+/g)??[''];
  for(const tk of tokens){
   const next=cur+tk;
   if(font.widthOfTextAtSize(next.trimEnd(),size)<=maxWidth||cur==='')cur=next;else{out.push(cur.trimEnd());cur=tk.trimStart();}
  }
  out.push(cur.trimEnd());
 }
 return out;
}

export async function renderInvoicePdf(model:InvoiceModel,lang:'ja'|'en',assets:InvoiceAssets,opts:{mode:InvoiceMode}):Promise<Uint8Array>{
 const official=opts.mode==='OFFICIAL';
 if(official){
  if(!model.issuer||!model.tax||!assets.sealPng||assets.sealPng.length===0)throw new GroupError('INVOICE_ISSUER_NOT_CONFIGURED',503);
  validateIssuer(model.issuer);
 }
 const t=T[lang];
 const pdf=await PDFDocument.create();pdf.registerFontkit(fontkit);
 // Deterministic metadata (no wall clock).
 const when=new Date(`${model.issuedOn}T00:00:00+09:00`);
 pdf.setCreationDate(when);pdf.setModificationDate(when);pdf.setProducer('SALOMON RENTAL STATION ZAO');pdf.setCreator('SALOMON RENTAL STATION ZAO');
 pdf.setTitle(`${model.invoiceNo}`);pdf.setSubject(`Invoice ${model.invoiceNo}`);pdf.setAuthor(model.issuer?.legalName??'SALOMON RENTAL STATION ZAO');
 // Only the characters this document can draw are kept (static labels, every model string, ASCII and the punctuation used). The subsetting is done with harfbuzz BEFORE embedding:
 // (subset-font needs Buffers, not plain Uint8Arrays.) fontkit's own subsetter drops glyphs of this font (found when rendering the first sample), and embedding the whole 5.7 MB face would make every invoice mail ~7 MB.
 const chars=new Set<string>();
 const add=(v:unknown)=>{if(typeof v==='string')for(const ch of v)chars.add(ch);};
 for(let c=0x20;c<0x7f;c++)chars.add(String.fromCharCode(c));
 add('¥−–→・（）：「」％‐ー、。・…×名受取返却年月日 /()%.,:-');add(Object.values(T.en).map(v=>typeof v==='string'?v:'').join(''));add(Object.values(t).map(v=>typeof v==='string'?v:'').join(''));add(t.page(88,88));
 add(model.invoiceNo);add(model.issuedOn);add(dateJa(model.issuedOn));add(model.billTo.name);add(model.group.groupNumber);add(model.group.label);add(model.group.pickupStoreName);add(model.group.returnStoreName);
 for(const i of model.items){add(i.name.ja);add(i.name.en);add(i.duration.ja);add(i.duration.en);}
 add(model.issuer?.legalName);add(model.issuer?.address);add(model.issuer?.legalNameEn);add(model.issuer?.addressEn);add(model.issuer?.registrationNumber);
 // Characters that come from DATA (not from our own fixed labels): each must exist in the font, otherwise it would be drawn blank.
 const dynamic=new Set<string>();for(const v of [model.invoiceNo,model.billTo.name,model.group.groupNumber,model.group.label,model.group.pickupStoreName,model.group.returnStoreName,model.issuer?.legalName,model.issuer?.address,model.issuer?.legalNameEn,model.issuer?.addressEn,...model.items.flatMap(i=>[i.name.ja,i.name.en,i.duration.ja,i.duration.en])])if(typeof v==='string')for(const ch of v)dynamic.add(ch);
 const subsetText=[...chars].sort().join('');
 const [regularBytes,boldBytes]=await Promise.all([subsetFont(Buffer.from(assets.fontRegular),subsetText,{targetFormat:'truetype'}),subsetFont(Buffer.from(assets.fontBold),subsetText,{targetFormat:'truetype'})]);
 // `locl` is switched off: with it this face swaps the digits after a hyphen (INV-G-000001) for a differently spaced set; ligatures are off because the `fi` ligature rendered with a gap.
 const features={locl:false,liga:false,dlig:false};
 const font=await pdf.embedFont(regularBytes,{subset:false,features}),bold=await pdf.embedFont(boldBytes,{subset:false,features});
 { const have=new Set(font.getCharacterSet());for(const ch of dynamic)if(!/\s/.test(ch)&&!have.has(ch.codePointAt(0)!))throw new GroupError('INVOICE_GLYPH_MISSING',500,{char:ch.codePointAt(0)}); }
 const logo=await pdf.embedPng(assets.logoPng);
 const seal=assets.sealPng&&assets.sealPng.length?await pdf.embedPng(assets.sealPng):null;
 const pages:PDFPage[]=[];
 let page!:PDFPage,y=0;
 const W=A4[0]-2*M;
 const text=(s:string,x:number,yy:number,o:{size?:number;bold?:boolean;color?:ReturnType<typeof rgb>;align?:'left'|'right';width?:number}={})=>{
  const f=o.bold?bold:font,size=o.size??9;
  // Safety net: a character that is not in the embedded subset would be drawn as a blank. Refuse to render such an invoice instead of issuing one with missing text.
  for(const ch of s)if(!chars.has(ch)&&!/\s/.test(ch))throw new GroupError('INVOICE_GLYPH_MISSING',500,{char:ch.codePointAt(0)});
  const w=f.widthOfTextAtSize(s,size);
  page.drawText(s,{x:o.align==='right'?x-w:x,y:yy,size,font:f,color:o.color??ink});
 };
 const hr=(yy:number,c=line,th=0.6)=>page.drawLine({start:{x:M,y:yy},end:{x:M+W,y:yy},thickness:th,color:c});
 const newPage=(first:boolean)=>{
  page=pdf.addPage(A4);pages.push(page);
  const lw=150,lh=lw*logo.height/logo.width;
  page.drawImage(logo,{x:M,y:A4[1]-M-lh,width:lw,height:lh});
  if(first){
   text(t.title,M+W,A4[1]-M-22,{size:24,bold:true,align:'right'});
   y=A4[1]-M-lh-26;
  }else{
   text(`${t.title}  ${model.invoiceNo}  ${t.cont}`,M+W,A4[1]-M-12,{size:9,color:gray,align:'right'});
   y=A4[1]-M-lh-22;
  }
  if(!official){
   page.drawText(t.test,{x:88,y:250,size:30,font:bold,color:rgb(0.82,0.1,0.1),opacity:0.22,rotate:degrees(38)});
  }
 };
 newPage(true);

 // --- BILL TO / meta
 const colR=M+W*0.58;
 text(t.billTo,M,y,{size:8,color:gray,bold:true});text(t.invoiceNo,colR,y,{size:8,color:gray,bold:true});
 y-=15;
 const billLines=wrap(model.billTo.name,bold,13,W*0.52);
 const metaTop=y;
 billLines.slice(0,3).forEach((l,i)=>text(l,M,y-i*16,{size:13,bold:true}));
 text(model.invoiceNo,colR,metaTop,{size:12,bold:true});
 let my=metaTop-20;
 text(t.issueDate,colR,my,{size:8,color:gray,bold:true});my-=13;text(lang==='ja'?dateJa(model.issuedOn):model.issuedOn,colR,my,{size:10});my-=20;
 text(t.group,colR,my,{size:8,color:gray,bold:true});my-=13;text(model.group.groupNumber,colR,my,{size:10});
 y=Math.min(metaTop-Math.min(billLines.length,3)*16,my)-18;

 // --- group box
 const stations=model.group.pickupStore===model.group.returnStore?model.group.pickupStoreName:(lang==='ja'?`受取 ${model.group.pickupStoreName} / 返却 ${model.group.returnStoreName}`:`${model.group.pickupStoreName} → ${model.group.returnStoreName}`);
 const period=model.group.period.startDate===model.group.period.endDate?model.group.period.startDate:`${model.group.period.startDate} – ${model.group.period.endDate}`;
 const rows:[string,string][]=[[t.period,period],[t.stations,stations],[t.people,lang==='ja'?`${model.group.memberCount}名`:String(model.group.memberCount)],[t.payment,t.paymentValue]];
 const label=model.group.label?.trim();
 const boxH=rows.length*15+14+(label?15:0);
 page.drawRectangle({x:M,y:y-boxH,width:W,height:boxH,color:soft});
 let by=y-16;
 if(label){text(wrap(label,bold,10,W-24)[0]!,M+12,by,{size:10,bold:true});by-=15;}
 for(const [k,v] of rows){text(k,M+12,by,{size:8.5,color:gray});text(wrap(v,font,9,W-190)[0]!,M+168,by,{size:9});by-=15;}
 y-=boxH+22;

 // --- items table
 const cx={item:M,dur:M+W*0.44,qtyR:M+W*0.64,unitR:M+W*0.82,amtR:M+W-6};
 const header=()=>{
  page.drawRectangle({x:M,y:y-4,width:W,height:17,color:ink});
  const hc=rgb(1,1,1);
  text(t.colItem,cx.item+6,y,{size:8,bold:true,color:hc});text(t.colDuration,cx.dur,y,{size:8,bold:true,color:hc});
  text(t.colQty,cx.qtyR,y,{size:8,bold:true,color:hc,align:'right'});text(t.colUnit,cx.unitR,y,{size:8,bold:true,color:hc,align:'right'});text(t.colAmount,cx.amtR,y,{size:8,bold:true,color:hc,align:'right'});
  y-=20;
 };
 header();
 for(const it of model.items){
  const nameLines=wrap(lang==='ja'?it.name.ja:it.name.en,font,9,cx.dur-cx.item-12);
  const durLines=wrap(lang==='ja'?it.duration.ja:it.duration.en,font,9,cx.qtyR-cx.dur-40);
  const n=Math.max(nameLines.length,durLines.length),h=n*12+8;
  if(y-h<BOTTOM+40){newPage(false);header();}
  nameLines.forEach((l,i)=>text(l,cx.item+6,y-i*12,{size:9}));durLines.forEach((l,i)=>text(l,cx.dur,y-i*12,{size:9}));
  text(String(it.quantity),cx.qtyR,y,{size:9,align:'right'});text(yen(it.unitJpy),cx.unitR,y,{size:9,align:'right'});text(yen(it.amountJpy),cx.amtR,y,{size:9,align:'right'});
  hr(y-5);y-=h;
 }
 y-=8;

 // --- summary (right aligned block); keep it together
 const sum:[string,string,boolean][]=[[t.subtotal,yen(model.subtotalJpy),false]];
 if(model.bundleDiscountJpy>0)sum.push([t.bundle,neg(model.bundleDiscountJpy),false]);
 if(model.memberDiscountJpy>0)sum.push([t.member,neg(model.memberDiscountJpy),false]);
 if(model.groupDiscountJpy>0)sum.push([t.groupDisc,neg(model.groupDiscountJpy),false]);
 sum.push([t.gross,yen(model.grossJpy),true]);
 const c=model.commission;
 const commissionLabel=c.method==='NONE'?t.commission:c.method==='PERCENT_BPS'?`${t.commission} (${(c.value!/100).toLocaleString('en-US',{maximumFractionDigits:2})}%)`:`${t.commission} (${t.fixed})`;
 if(c.amountJpy>0)sum.push([commissionLabel,neg(c.amountJpy),false]);
 const need=sum.length*17+60+(model.tax?96:0)+(official?118:70);
 if(y-need<BOTTOM){newPage(false);}
 const sx=M+W*0.46;
 for(const [k,v,strong] of sum){
  if(strong)hr(y+11,ink,0.9);
  text(k,sx,y,{size:9.5,bold:strong});text(v,M+W-6,y,{size:9.5,bold:strong,align:'right'});y-=17;
 }
 hr(y+11,ink,1.4);y-=6;
 text(t.total,sx,y,{size:10.5,bold:true});text(yen(model.netJpy),M+W-6,y-2,{size:17,bold:true,align:'right'});y-=34;

 // --- tax breakdown
 if(model.tax){
  const tx=model.tax;
  text(t.taxTitle,M,y,{size:8.5,bold:true,color:gray});y-=14;
  const tc=[M,M+W*0.30,M+W*0.55,M+W*0.80];
  page.drawRectangle({x:M,y:y-4,width:W,height:15,color:soft});
  text(t.taxRate,tc[0]!+6,y,{size:8,bold:true});text(t.taxIncl,tc[1]!+W*0.2,y,{size:8,bold:true,align:'right'});text(t.taxExcl,tc[2]!+W*0.2,y,{size:8,bold:true,align:'right'});text(t.taxAmt,M+W-6,y,{size:8,bold:true,align:'right'});y-=17;
  text(`${(tx.rateBps/100).toLocaleString('en-US',{maximumFractionDigits:2})}%`,tc[0]!+6,y,{size:9});
  text(yen(tx.considerationInclusiveJpy),tc[1]!+W*0.2,y,{size:9,align:'right'});text(yen(tx.considerationExclusiveJpy),tc[2]!+W*0.2,y,{size:9,align:'right'});text(yen(tx.taxJpy),M+W-6,y,{size:9,align:'right'});y-=14;
  for(const l of wrap(tx.basis==='NET'?t.basisNet:t.basisGross,font,8,W)){text(l,M,y,{size:8,color:gray});y-=11;}
  y-=8;
 }

 // --- issuer (+ seal)
 const iss=model.issuer;
 hr(y+6);y-=10;
 text(t.issuer,M,y,{size:8,bold:true,color:gray});y-=14;
 if(iss){
  const name=lang==='en'&&iss.legalNameEn?`${iss.legalName} (${iss.legalNameEn})`:iss.legalName;
  const addr=lang==='en'&&iss.addressEn?`${iss.address} / ${iss.addressEn}`:iss.address;
  const tw=W-100;
  let iy=y;
  for(const l of wrap(name,bold,11,tw)){text(l,M,iy,{size:11,bold:true});iy-=15;}
  for(const l of wrap(addr,font,9,tw)){text(l,M,iy,{size:9});iy-=12;}
  text(`${t.regNo}: ${iss.registrationNumber}`,M,iy,{size:9});iy-=12;
  if(seal){const s=70;page.drawImage(seal,{x:M+W-s-4,y:y-s+10,width:s,height:s*seal.height/seal.width,blendMode:BlendMode.Multiply});}
  y=Math.min(iy,seal?y-70:iy)-8;
 }
 for(const l of wrap(t.note,font,8,W)){text(l,M,y,{size:8,color:gray});y-=11;}
 for(const l of wrap(t.nonOfficial,font,8,W)){text(l,M,y,{size:8,color:gray});y-=11;}

 // --- footers
 pages.forEach((p,i)=>{page=p;hr(BOTTOM-14);
  text(`${model.invoiceNo}`,M,BOTTOM-28,{size:8,color:gray});text(t.page(i+1,pages.length),M+W,BOTTOM-28,{size:8,color:gray,align:'right'});});
 return await pdf.save({useObjectStreams:false});
}
