 'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {SaveBookingAccess} from './BookingAccess';
import {BookingCancellation,type CancellationStatus} from './BookingCancellation';
import {SquareCardPayment} from './SquareCardPayment';
import {StaffOrderCustomer} from './StaffOrderCustomer';
import {GuestRecovery} from './GuestRecovery';
import {GuestAvatarPreview} from './GuestAvatarPreview';
import {WEAR_COLOR_NOTICE} from './wear-copy';
import {fitBadge,fitNotice,fitManualNotice} from './fit-copy';
import type {FitMeta} from '../../../../packages/contracts/src/size-edge';
import {StoreNotice} from './StoreNotice';
import {STORE_LABEL,storeName,yen,discountYen,byWearSize,jstDateTime,couponAdvanceFolded} from './guest-format';
import type {Direction} from '../../../../packages/contracts/src/recommendation';
import type {Locale} from '../../../../packages/core/src/content/public-pages';
import {profileFields} from '../../../../packages/contracts/src/profile-fields';
import './public.css';
import './guest.css';
import {useProductionCopy} from './ProductionCopy';
import {PublicHeader} from './PublicChrome';
type Member={items:string[]|null;key:string;sport:string;heightCm:number|null;footCm:number|null;adultAtStart:boolean;tier:string;ski:{weightKg:number|null;ageAtStart:number|null;skierType:string|null}|null;poleSize:string|null;premiumModel:string|null;jacketSize:string|null;pantsSize:string|null;wearSport:string|null};
type Period={startDate:string;endDate:string;startAt:'08:30'|'13:00';returnBy:'12:00'|'17:00'};
type Input={contractVersion:'INTEGRATED_V1_4';pickupStore:string;returnStore:string;period:Period;members:Member[]};
type Options={salesStops?:{store:string;day:string}[];models:{key:string;name:string;season:string;sport:string;lengths:string[]}[];sizes:{key:string;label:string;family:string;age:string;tier:string;poleStores?:string[]}[]};
type Contact={displayName:string;email:string;termsAccepted:boolean;accommodationName?:string};
type Draft={checkout?:{applicationId:string;locations:Record<string,string>}|null;id:string;revision:number;input:Input|null;locked:boolean;priceReviewRequired:boolean;selection:{directions:Record<string,string>;wantAdvance:boolean;couponCode?:string|null;contact?:Contact}|null;preview:{members:{key:string;reason:string|null;price:Record<string,unknown>|null;priceError:string|null;candidates:Record<string,{lengthCm:number;sizeLabel?:string;fit?:FitMeta}|null>;manualFit?:{fit:FitMeta;lengthCm:number;sizeLabel?:string}}[]}|null;hold:{state:string;expiresAt:string}|null;estimate:{subtotalJpy:number;bundleDiscountJpy?:number;couponDiscountJpy?:number;advanceDiscountJpy:number;totalJpy:number;coupon?:{status:string;code:string|null}|null}|null;reviewHash:string|null;quote:{snapshot:{totalJpy:number};snapshotSha256:string;validity:string}|null;booking:{cancellation:CancellationStatus|null;id:string;state:string;qr:string|null;qrImage:string|null;payments:{state:string}[];priceSnapshot:{totalJpy:number};termsReconsentRequired?:boolean}|null;simulation?:boolean;customerProfileId?:string|null};
// Each mounted booking flow owns one client (Issue #47 TD FB #7010252887): endpoint, headers, whether browser storage may be
// used, and the in-flight context start. Nothing is shared between mounts, so a guest flow and a staff New order flow (or two
// staff sessions) can never borrow each other's route, header, storage or pending /context. The guest flow keeps its existing
// draft-scoped sessionStorage recovery; the staff flow (a shared counter device) never touches browser storage at all.
type BookingClient={readonly mode:'guest'|'staff';readonly storage:boolean;request(path:string,body?:unknown):ReturnType<Response["json"]>;start():Promise<unknown>};
function bookingClient(stamp?:string):BookingClient{
 const base=stamp?'/api/staff-orders':'/api/guest',headers:Record<string,string>=stamp?{'content-type':'application/json','x-zao-session':stamp}:{'content-type':'application/json'};
 // One POST /context per client even when React mounts effects twice; another client never sees this promise.
 let starting:Promise<unknown>|null=null;
 const client:BookingClient={mode:stamp?'staff':'guest',storage:!stamp,start(){if(!starting)starting=client.request('/context',{}).finally(()=>{starting=null;});return starting;},async request(path:string,body?:unknown){const r=await fetch(base+path,{cache:'no-store',method:body===undefined?'GET':'POST',headers,...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await r.json();if(!r.ok)throw Object.assign(new Error(data.error),{status:r.status});return data;}};
 return client;
}
function draftStorage(c:BookingClient){if(!c.storage)throw Error('NO_STORAGE');return sessionStorage;}
// CH-04 previously cached the whole Input (including body measurements) under this key,
// unscoped to any context/draft id. UIR-01: a cookie expiry or explicit logout creates a
// fresh guest context (POST /context returns 201, not 401) and open() only overwrites input
// when the new draft already has one, so the old context's body data reappeared and could be
// resubmitted under the new context. UIR-02: JSON.parse with no shape check could also hand
// render code a malformed object. Full read/write of this cache is removed; only a one-time
// discard of any value a pre-fix session already wrote remains.
const INPUT_STORAGE_KEY='zao-guest-draft-input';
function clearStoredInput(c:BookingClient){if(!c.storage)return;try{draftStorage(c).removeItem(INPUT_STORAGE_KEY);}catch{}}
// CH-04B: reload-safe recovery of unsaved step 0-1 Input, scoped to exactly one server draft. Only
// Input is stored (never contact, payment, access/recovery/QR or session data), under a versioned
// per-draft key, and only in sessionStorage. A cached value is restored only while the same unlocked
// draft is still at the same revision with the same server Input; anything else is discarded. A
// restore changes local state only: no request is sent, and contractSynced stays false until the
// ordinary server save path runs again.
const DRAFT_INPUT_PREFIX='zao-guest-draft-input:v2:';
type InputEnvelope={schemaVersion:2;draftId:string;baseRevision:number;baseServerInputFingerprint:string;input:Input};
/** Deterministic non-secret digest of the server Input the cache was based on (equality check only). */
function inputFingerprint(v:unknown){const s=JSON.stringify(v??null);let a=0xdeadbeef,b=0x41c6ce57;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);a=Math.imul(a^c,2654435761);b=Math.imul(b^c,1597334677);}a=Math.imul(a^(a>>>16),2246822507)^Math.imul(b^(b>>>13),3266489909);b=Math.imul(b^(b>>>16),2246822507)^Math.imul(a^(a>>>13),3266489909);return (b>>>0).toString(16).padStart(8,'0')+(a>>>0).toString(16).padStart(8,'0');}
const isStr=(v:unknown)=>typeof v==='string',isNum=(v:unknown)=>typeof v==='number'&&Number.isFinite(v),isOptStr=(v:unknown)=>v===null||typeof v==='string';
const exactKeys=(v:object,keys:string[])=>Object.keys(v).sort().join()===[...keys].sort().join();
function isMember(v:unknown):v is Member{if(!v||typeof v!=='object'||Array.isArray(v))return false;const m=v as Record<string,unknown>,ski=m.ski as Record<string,unknown>|null;
 return exactKeys(m,['key','sport','heightCm','footCm','adultAtStart','tier','ski','poleSize','premiumModel','jacketSize','pantsSize','wearSport','items'])&&(m.items===null||Array.isArray(m.items)&&(m.items as unknown[]).every(isStr))&&isStr(m.key)&&isStr(m.sport)&&(m.heightCm===null||isNum(m.heightCm))&&(m.footCm===null||isNum(m.footCm))&&typeof m.adultAtStart==='boolean'&&isStr(m.tier)
  &&(ski===null||(!!ski&&typeof ski==='object'&&exactKeys(ski,['weightKg','ageAtStart','skierType'])&&(ski.weightKg===null||isNum(ski.weightKg))&&(ski.ageAtStart===null||isNum(ski.ageAtStart))&&isOptStr(ski.skierType)))&&isOptStr(m.poleSize)&&isOptStr(m.premiumModel)&&isOptStr(m.jacketSize)&&isOptStr(m.pantsSize)&&isOptStr(m.wearSport);}
function isInput(v:unknown):v is Input{if(!v||typeof v!=='object'||Array.isArray(v))return false;const i=v as Record<string,unknown>,p=i.period as Record<string,unknown>|null;
 return exactKeys(i,['contractVersion','pickupStore','returnStore','period','members'])&&i.contractVersion==='INTEGRATED_V1_4'&&isStr(i.pickupStore)&&isStr(i.returnStore)&&!!p&&typeof p==='object'&&exactKeys(p,['startDate','endDate','startAt','returnBy'])&&isStr(p.startDate)&&isStr(p.endDate)&&['08:30','13:00'].includes(p.startAt as string)&&['12:00','17:00'].includes(p.returnBy as string)&&Array.isArray(i.members)&&i.members.length>=1&&i.members.length<=20&&i.members.every(isMember);}
/** R67: drafts saved before V1.4 (slot + single itemFamily) are read as V1.4 boundaries + items. */
function upgradeInput(v:unknown):Input|null{if(isInput(v))return v;if(!v||typeof v!=='object')return null;const i=v as Record<string,unknown>,p=(i.period??{}) as Record<string,unknown>,slot=String(p.slot??'DAY');
 const period:Period={startDate:String(p.startDate??''),endDate:String(p.endDate??''),startAt:slot==='PM'?'13:00':'08:30',returnBy:slot==='AM'?'12:00':'17:00'};
 const members=Array.isArray(i.members)?(i.members as Record<string,unknown>[]).map(m=>{const {itemFamily,...rest}=m;return {...rest,items:typeof itemFamily==='string'&&itemFamily?[itemFamily]:null} as unknown as Member;}):[];
 const out={contractVersion:'INTEGRATED_V1_4' as const,pickupStore:String(i.pickupStore??'MOUNTAIN_BASE'),returnStore:String(i.returnStore??'MOUNTAIN_BASE'),period,members};return isInput(out)?out:null;}
function draftInputKeys(c:BookingClient){const out:string[]=[];if(!c.storage)return out;try{for(let n=0;n<draftStorage(c).length;n++){const k=draftStorage(c).key(n);if(k?.startsWith(DRAFT_INPUT_PREFIX))out.push(k);}}catch{}return out;}
/** Removes every draft-input cache except the one belonging to keepDraftId (if given). */
function clearDraftInputs(c:BookingClient,keepDraftId?:string){for(const k of draftInputKeys(c))if(keepDraftId===undefined||k!==DRAFT_INPUT_PREFIX+keepDraftId)try{draftStorage(c).removeItem(k);}catch{}}
function writeDraftInput(c:BookingClient,e:InputEnvelope){if(!c.storage)return;try{draftStorage(c).setItem(DRAFT_INPUT_PREFIX+e.draftId,JSON.stringify(e));}catch{}}
function removeDraftInput(c:BookingClient,draftId:string){if(!c.storage)return;try{draftStorage(c).removeItem(DRAFT_INPUT_PREFIX+draftId);}catch{}}
/** The restorable Input for exactly this draft, or null. A present but non-restorable value is discarded. */
function takeDraftInput(c:BookingClient,d:{id:string;revision:number;input:Input|null;locked:boolean;booking:unknown}):Input|null{
 if(!c.storage)return null;let raw:string|null;try{raw=draftStorage(c).getItem(DRAFT_INPUT_PREFIX+d.id);}catch{return null;}
 if(raw===null)return null;
 try{const e=JSON.parse(raw) as Partial<InputEnvelope>|null;
  if(e&&typeof e==='object'&&e.schemaVersion===2&&e.draftId===d.id&&!d.locked&&!d.booking&&e.baseRevision===d.revision&&e.baseServerInputFingerprint===inputFingerprint(d.input)&&isInput(e.input)&&JSON.stringify(e.input)!==JSON.stringify(d.input))return e.input;
 }catch{}
 removeDraftInput(c,d.id);return null;
}
// Body and safety values start unset: only what the guest explicitly enters is ever saved.
const blankSki=()=>({weightKg:null,ageAtStart:null,skierType:null});
// ISO 11088 skier type in behaviour-based wording. It is the DIN input and is never a generic ski level.
const SKIER_TYPE_COPY:[string,string,string][]=[['TYPE_I','タイプI：控えめに滑る。ゆっくりめのスピードで、緩やか〜中程度の斜面を好む','Type I: I ski cautiously, at slower speeds, on gentle to moderate slopes'],['TYPE_II','タイプII：いろいろなスピードで、さまざまな斜面を滑る（タイプI・IIIのどちらにも当てはまらない）','Type II: I ski at a variety of speeds on varied terrain (neither Type I nor Type III)'],['TYPE_III','タイプIII：積極的に滑る。速いスピードで、急斜面や難しい斜面を好む','Type III: I ski aggressively, at high speeds, on steep and difficult terrain']];
/** An emptied numeric field stays unset; it is never replaced by a plausible value. */
const num=(v:string)=>v.trim()===''?null:Number(v);
function blank(n:number):Member{return {items:null,key:'person-'+n,sport:'SKI',heightCm:null,footCm:null,adultAtStart:true,tier:'REGULAR',ski:blankSki(),poleSize:null,premiumModel:null,jacketSize:null,pantsSize:null,wearSport:null};}
function blankInput():Input{return {contractVersion:'INTEGRATED_V1_4',pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',period:{startDate:'',endDate:'',startAt:'08:30',returnBy:'17:00'},members:[blank(1)]};}
function periodValid(i:Input):boolean{return Boolean(i.period.startDate&&i.period.endDate&&i.period.endDate>=i.period.startDate);}
// UIR-03/UIR-04: the step reachable via history (or an in-app back/forward action) must
// reflect what is actually safe to show right now, not just which fields happen to exist on
// the last-fetched draft. Once a draft is locked (a HOLD/payment attempt already submitted, or
// a confirmed booking), every editable field is disabled regardless of step -- there is no way
// for a local edit to diverge from it any more, and hiding it behind a lower step would revive
// nothing editable while incorrectly blocking a legitimate view of an already-confirmed review
// (the server also does not always echo `input` back once locked, which alone would otherwise
// wrongly cap this at step 1). Before locking, two independent conditions must hold before any
// server-derived step (preview/selection/review) can be reached again: the currently displayed
// input must still match what the server actually has on file for this draft (inputSynced), and
// once a selection exists, the displayed candidate directions/advance choice must still match it
// (selectionSynced). Diverge either one -- e.g. editing equipment after already reaching the
// final review, then using Back/Forward -- and only the local, always-safe step 1 form (or
// step 0) remains reachable until the user explicitly resubmits through the normal
// save/preview/selection calls, which is the only path allowed to restore a higher step.
const normCoupon=(v:string|null|undefined)=>(v??'').trim().toUpperCase();
const COUPON_ERRORS=new Set(['COUPON_ATTEMPTS_EXCEEDED','COUPON_NOT_FOUND','COUPON_NOT_APPLICABLE','COUPON_INACTIVE','COUPON_EXPIRED','COUPON_LIMIT_REACHED','DISCOUNTS_NOT_COMBINABLE','PROMOTION_POLICY_UNRESOLVED','WEAR_COUPON_COMBINATION_UNAPPROVED','DISCOUNT_WINDOW_CLOSED','COUPON_TOTAL_ZERO']);
function computeMaxStep(d:Draft|null,input:Input,directions:Record<string,string>,advance:boolean,coupon:string):number{
 if(!d)return 0;
 if(d.locked)return 3;
 let m=periodValid(input)?1:0;
 const inputSynced=Boolean(d.input)&&JSON.stringify(input)===JSON.stringify(d.input);
 if(!inputSynced)return m;
 if(d.preview)m=2;
 const selectionSynced=!d.selection||(JSON.stringify(directions)===JSON.stringify(d.selection.directions)&&advance===d.selection.wantAdvance&&normCoupon(coupon)===normCoupon(d.selection.couponCode));
 if(!selectionSynced)return m;
 if(d.selection||d.booking||d.hold)m=3;
 return m;
}
const GUEST_ERROR_COPY:Record<string,{ja:string;en:string}>={COUPON_NOT_FOUND:{ja:'このクーポンコードは見つかりません。入力内容をご確認ください。',en:'This coupon code was not found. Please check the code.'},COUPON_NOT_APPLICABLE:{ja:'このクーポンコードは使えません。コード・ご利用日・店舗・他の割引との併用をご確認ください。',en:'This coupon code cannot be used. Check the code, dates, station and any other discount you selected.'},COUPON_TOTAL_ZERO:{ja:'このクーポンを適用するとお支払い額が0円になるため、この予約では使えません。クーポンを解除するか、別のコードをお試しください。',en:'Applying this coupon would bring the amount due to 0 yen, so it cannot be used for this booking. Remove it or try another code.'},COUPON_ATTEMPTS_EXCEEDED:{ja:'クーポンコードの入力に失敗した回数が多いため、しばらくしてからもう一度お試しください。',en:'Too many unsuccessful coupon attempts. Please try again in a few minutes.'},COUPON_INACTIVE:{ja:'このクーポンは現在有効ではありません。',en:'This coupon is not currently valid.'},COUPON_EXPIRED:{ja:'このクーポンは現在有効ではありません。',en:'This coupon is not currently valid.'},COUPON_LIMIT_REACHED:{ja:'このクーポンは利用上限に達しました。',en:'This coupon has reached its usage limit.'},DISCOUNTS_NOT_COMBINABLE:{ja:'このクーポンは、選択中の割引（早割など）と併用できません。',en:'This coupon cannot be combined with the discount you selected (such as the advance payment discount).'},PROMOTION_POLICY_UNRESOLVED:{ja:'現在、このクーポンはご利用いただけません。店舗へお問い合わせください。',en:'This coupon is not available right now. Please contact the station.'},WEAR_COUPON_COMBINATION_UNAPPROVED:{ja:'このクーポンは、ウェアを含むご予約の組み合わせではご利用いただけません。',en:'This coupon cannot be used with this combination that includes wear.'},DISCOUNT_WINDOW_CLOSED:{ja:'この割引の受付期間外のため、ご利用いただけません。',en:'This discount is outside its availability period.'},SALES_STOPPED:{ja:'選択した期間に受付を停止している日（臨時休業など）が含まれるため、予約できません。日程または店舗を変更してください。',en:'The selected period includes a day when bookings are stopped (for example a temporary closure). Change the dates or the station.'},TERMS_REACCEPT_REQUIRED:{ja:'利用規約が更新されています。下の内容を確認して同意すると、お支払いへ進めます。',en:'The rental terms have been updated. Review and accept them below to continue to payment.'},TERMS_RECONSENT_NOT_ALLOWED:{ja:'この予約は規約の再同意ができない状態です（お支払い処理中・確定済み、または在庫の確保期限切れ）。決済状況を更新するか、店舗へお問い合わせください。',en:'This booking can no longer be re-accepted (payment in progress or completed, or the stock reservation expired). Check for a payment update or contact the station.'},TERMS_VERSION_MISMATCH:{ja:'利用規約が更新されました。ページを再読み込みし、最新の規約を確認して同意してください。',en:'The rental terms have been updated. Reload the page, review the current terms and accept them.'},TERMS_ACCEPTANCE_REQUIRED:{ja:'利用規約とキャンセル・返金条件への同意が必要です。',en:'Please accept the Rental Terms and Cancellation and Refund Policy.'},ACCOMMODATION_NAME_REQUIRED:{ja:'宿泊施設名を入力してください。宿泊しない場合は「宿泊なし（日帰り）」と入力してください。',en:'Enter your accommodation name. If you are not staying overnight, enter "Not staying overnight (day trip)".'},INVALID_ACCOMMODATION_NAME:{ja:'宿泊施設名は120文字以内で、改行などを含めずに入力してください。',en:'Use up to 120 characters for the accommodation name, without line breaks.'},LEGAL_DOCUMENTS_NOT_APPROVED:{ja:'利用規約などの公開準備中のため、現在はお支払いいただけません。',en:'Payment is not available yet while the terms and policies are being prepared for publication.'},STALE_DRAFT:{ja:'この予約はほかの操作で更新されました。最新の内容を読み込み直してください。',en:'This draft changed elsewhere. Reload the latest saved result.'},SELECTION_INVALID:{ja:'選択したサイズの組み合わせが無効になりました。候補をもう一度選び直してください。',en:'The selected size combination is no longer valid. Choose your sizes again.'},CATALOG_SELECTION_INVALID:{ja:'選択した用品が現在の在庫条件に合いません。用品とサイズをやり直してください。',en:'The selected item no longer matches the current catalogue. Redo the equipment and size step.'},MODEL_RELEASE_CHANGED:{ja:'選択したモデルが変更されました。モデルを選び直してください。',en:'The selected model has changed. Choose a model again.'},PRICE_CHANGED_REVIEW_REQUIRED:{ja:'料金が更新されました。新しい合計金額を確認してから、もう一度お支払いください。',en:'The price has changed. Review the new total, then pay again.'},HOLD_OR_QUOTE_RECONCILIATION_REQUIRED:{ja:'選択した条件では在庫を確保できませんでした。この予約画面を閉じて、用品・サイズ・日程を変えてやり直してください。',en:'We could not reserve stock for this selection. Close this booking screen and start again with different equipment, sizes or dates.'},STALE_PRICE_REVIEW:{ja:'見積が更新されたか、在庫の確保期限が切れました。最新の内容を読み込み直してください。',en:'The estimate changed or the stock reservation expired. Reload the latest saved result.'},PRICE_REVIEW_REQUIRED:{ja:'進める前に新しい見積の確認が必要です。',en:'Review the updated estimate before continuing.'},PRICE_REVIEW_UNAVAILABLE:{ja:'見積の確認情報を取得できませんでした。最新の内容を読み込み直してください。',en:'The estimate details could not be loaded. Reload the latest saved result.'},DRAFT_ALREADY_SELECTED:{ja:'この内容はすでに確定済みです。最新の内容を読み込み直してください。',en:'This selection is already confirmed. Reload the latest saved result.'},INVALID_PERIOD:{ja:'利用開始日・終了日を確認してください（終了日は開始日以降、最大10日）。',en:'Check the start and end dates (end date on or after start, up to 10 days).'},INVALID_GROUP:{ja:'利用人数を確認してください。',en:'Check the number of people in the group.'},INVALID_LOCALE:{ja:'表示言語の設定に問題がありました。ページを再読み込みしてください。',en:'There was a problem with the language setting. Reload the page.'},MODEL_NOT_RELEASED:{ja:'選択したモデルは現在公開されていません。別のモデルを選んでください。',en:'The selected model is not currently available. Choose another model.'},SELECTION_REQUIRED:{ja:'全員分のサイズを選択してください。',en:'Choose a size for every person before continuing.'},INPUT_REQUIRED:{ja:'必須項目が未入力です。内容を確認してください。',en:'Some required details are missing. Check the form and try again.'},IDEMPOTENCY_MISMATCH:{ja:'直前の操作と内容が一致しませんでした。もう一度やり直してください。',en:'The request did not match the previous attempt. Please try again.'},FORBIDDEN:{ja:'この操作を行う権限がありません。',en:'You do not have permission to do this.'},NO_PAYMENT_ATTEMPT:{ja:'まだ決済の照合対象がありません。',en:'There is no saved request to check yet.'},PAYMENT_NOT_CONNECTED_CHARGE_DISABLED:{ja:'この環境では決済接続が未設定です。',en:'Payment is not connected in this environment.'},PAYMENT_READ_UNCONNECTED:{ja:'この環境では決済状態を確認できません。',en:'Payment status cannot be checked in this environment.'},GUEST_UNCONNECTED:{ja:'この環境では予約機能が未接続です。',en:'Booking is not connected in this environment.'},GUEST_PREVIEW_UNCONNECTED:{ja:'この環境では候補確認が未接続です。',en:'Preview is not connected in this environment.'},CONTRACT_VERSION_REQUIRED:{ja:'条件の再確認が必要です。用品とサイズをもう一度選び直してください。',en:'Your selection needs to be reconfirmed. Redo the equipment and size step.'},DUPLICATE_MEMBER:{ja:'利用者の情報が重複しています。人数と入力内容を確認してください。',en:'Duplicate person details were found. Check the group size and each person’s details.'},INVALID_EQUIPMENT_PROFILE:{ja:'身長・足サイズなどの入力を確認してください。',en:'Check the height, foot size and related details you entered.'},INVALID_RECOMMENDATION_INPUT:{ja:'用品の選択内容に問題があります。用品とサイズをやり直してください。',en:'There is a problem with the equipment selection. Redo the equipment and size step.'},INVALID_WEAR_PROFILE:{ja:'ウェアのサイズ選択を確認してください。',en:'Check the wear size you selected.'},MODEL_PROMISE_REQUIRED:{ja:'Premiumではモデルの選択が必要です。',en:'Choose a model to continue with Premium.'},POLE_VARIANT_MISMATCH:{ja:'用品の条件を再確認してください。',en:'Please check your equipment selection.'},PRODUCT_NOT_OFFERED:{ja:'選択した組み合わせは現在ご利用いただけません。用品とサイズをやり直してください。',en:'That combination is not currently available. Redo the equipment and size step.'},SIZE_NOT_APPLICABLE:{ja:'その年齢区分・プランではそのサイズを選べません。',en:'That size is not available for the chosen age category or plan.'},SKIER_TYPE_REQUIRED:{ja:'ビンディング設定のため、スキーをご利用の方の滑り方を選んでください。',en:'Choose how each skier skis so the binding can be set.'},SKI_PROFILE_OR_AGE_MISMATCH:{ja:'年齢区分とスキー情報の入力を確認してください。',en:'Check that the age category and ski details match.'},UNNECESSARY_SNOWBOARD_INPUT:{ja:'スノーボード選択時はスキー用の項目を入力しないでください。',en:'Clear the ski-only fields when snowboard is selected.'},WEAR_VARIANT_MISMATCH:{ja:'ウェアのサイズ選択を確認してください。',en:'Check the wear size you selected.'},ANALYTICS_SHAPE:{ja:'内部データの形式でエラーが発生しました。もう一度お試しください。',en:'An internal data error occurred. Please try again.'},IMMUTABLE_RESERVATION:{ja:'この予約は確定済みのため変更できません。',en:'This booking is already confirmed and can no longer be changed.'},INCOMPLETE_SET:{ja:'選択した構成が揃っていません。用品とサイズを確認してください。',en:'The selected set is incomplete. Check the equipment and size step.'},INCOMPLETE_WEAR_SET:{ja:'ウェアの構成が揃っていません。ジャケット・パンツのサイズを確認してください。',en:'The wear set is incomplete. Check the jacket and pants sizes.'},INVALID_CLOCK:{ja:'日時の取得でエラーが発生しました。もう一度お試しください。',en:'There was a problem reading the current time. Please try again.'},INVALID_CONDITIONS:{ja:'利用日と全構成品のサイズを選択してください。',en:'Choose the rental dates and a size for every item.'},INVALID_CONTINUATION_CONTEXT:{ja:'続きの操作を行うための情報が正しくありません。最新の内容を読み込み直してください。',en:'The context for continuing is invalid. Reload the latest saved result.'},INVALID_DATE:{ja:'有効な日付を指定してください。',en:'Enter a valid date.'},INVALID_PRODUCT_CLASS:{ja:'選択した用品の種類に問題があります。用品とサイズをやり直してください。',en:'There is a problem with the selected equipment type. Redo the equipment and size step.'},MODEL_PROMISE_MISMATCH:{ja:'選択したモデルが条件と一致しません。モデルを選び直してください。',en:'The selected model no longer matches. Choose a model again.'},PERIOD_ENDED:{ja:'指定した利用期間はすでに終了しています。日程を選び直してください。',en:'The selected rental period has already ended. Choose different dates.'},WEAR_EXPLICIT_SIZE_REQUIRED:{ja:'ウェアはサイズを明示的に選択してください。',en:'Choose an explicit size for the wear item.'}};
const BOOKING_STATE_COPY:Record<string,{ja:string;en:string}>={CONFIRMED:{ja:'予約が確定しました',en:'Booking confirmed'},CANCELLED:{ja:'キャンセル済み',en:'Cancelled'},DRAFT:{ja:'未確定',en:'Not yet submitted'},PAYMENT_PENDING:{ja:'決済照合待ち',en:'Waiting on payment'},PAYMENT_REVIEW:{ja:'決済確認が必要です',en:'Payment needs review'},CONFIRMED_DEV:{ja:'予約が確定しました',en:'Booking confirmed'},COMPLETED:{ja:'ご利用が完了しました',en:'Rental completed'},COMPLETED_DEV:{ja:'ご利用が完了しました',en:'Rental completed'}};
const PAYMENT_STATE_COPY:Record<string,{ja:string;en:string}>={SUBMITTING:{ja:'送信中',en:'Submitting'},UNKNOWN:{ja:'確認できませんでした。しばらくしてからもう一度照合してください',en:'Could not be confirmed yet. Check again shortly.'},PENDING:{ja:'処理中',en:'Pending'},COMPLETED:{ja:'完了',en:'Completed'},FAILED:{ja:'失敗しました',en:'Failed'},REVIEW:{ja:'確認が必要です',en:'Needs review'}};
// UX-3A: quote validity is an internal reconciliation state. Map every known value to a
// customer-facing sentence; an unmapped value still falls back to customer-safe generic text
// rather than ever rendering the raw enum. (HOLD state is shown only through the NR-03 panels.)
const QUOTE_VALIDITY_COPY:Record<string,{ja:string;en:string}>={VALID_PRIVATE_ESTIMATE:{ja:'有効です',en:'Valid'},EXPIRED:{ja:'期限切れのため再確認が必要です',en:'Expired — please reload and review'},HOLD_EXPIRED_OR_RELEASED:{ja:'在庫確保が終了したため再確認が必要です',en:'The stock hold ended — please reload and review'},HOLD_CONDITIONS_MISMATCH:{ja:'内容が変更されたため再確認が必要です',en:'Conditions changed — please reload and review'},HOLD_RECONCILIATION_REQUIRED:{ja:'決済状況の確認待ちです',en:'Checking the payment result'}};
const quoteValidityText=(ja:boolean,s:string)=>{const c=QUOTE_VALIDITY_COPY[s];return c?(ja?c.ja:c.en):(ja?'状態を確認中です':'Status is being checked');};
const START_OPTIONS:[Period['startAt'],string,string][]=[['08:30','朝から','From morning'],['13:00','午後から','From afternoon']];
const RETURN_OPTIONS:[Period['returnBy'],string,string][]=[['12:00','昼まで','By noon'],['17:00','17:00まで','By 5:00 PM']];
/** The stepper names exactly the four actual stages, 1:1 with the step numbers below. */
const STEPS:[string,string,string][]=[['DATES','日程・店舗','Dates & stores'],['GEAR','用品・利用者情報','Equipment & people'],['SIZE','サイズ選択','Choose sizes'],['REVIEW','確認・支払い','Review & pay']];
// CH-02: a preview reason is an internal feasibility code; only mapped customer copy is shown.
const PREVIEW_REASON_COPY:Record<string,{ja:string;en:string}>={INSUFFICIENT:{ja:'選択した条件では在庫を確保できる候補がありません。用品またはサイズを変更してください。',en:'No option can be reserved for these conditions. Change the equipment or sizes.'},TRANSFER_PLAN_REQUIRED:{ja:'この組み合わせは店舗間の移動が必要なため、現在はご案内できません。受取・返却店舗または日程を変更してください。',en:'This combination needs a transfer between stores and cannot be offered right now. Change the stores or dates.'},INDETERMINATE:{ja:'在庫を確認できない候補がありました。条件を変更するか、しばらくしてからもう一度お試しください。',en:'Some options could not be checked. Change the conditions or try again shortly.'},INDETERMINATE_SOME_CANDIDATES:{ja:'一部の候補は在庫を確認できませんでした。表示されている候補から選んでください。',en:'Some options could not be checked. Choose from the options shown.'}};
const previewReasonText=(ja:boolean,r:string)=>{const c=PREVIEW_REASON_COPY[r];return c?(ja?c.ja:c.en):(ja?'一部の候補はご案内できません。条件を変更してください。':'Some options are not available. Change the conditions.');};
// After these checkout/price outcomes the server draft itself changed (new quote, lock, hold state),
// so the saved draft is re-read (GET only) to show the actual current state. Never a payment retry.
const REFRESH_ON_ERROR=new Set(['PRICE_CHANGED_REVIEW_REQUIRED','PRICE_REVIEW_REQUIRED','HOLD_OR_QUOTE_RECONCILIATION_REQUIRED']);
export type GuestLegalLinks={complete:boolean;terms?:string|undefined;cancellation?:string|undefined;termsBundle?:{version:string;sha256:string}|undefined};
type GuestBookingProps={locale:Locale;legal?:GuestLegalLinks;staff?:{stamp:string}|undefined};
/** Remounts the flow whenever the mode or staff session changes, so no state, request or pending answer crosses over. */
export function GuestBooking(props:GuestBookingProps){return <BookingFlow key={props.staff?'staff:'+props.staff.stamp:'guest'} {...props}/>;}
function BookingFlow({locale,legal,staff}:GuestBookingProps){const [client]=useState(()=>bookingClient(staff?.stamp)),request=client.request;const productionCopy=useProductionCopy(),ja=locale==='ja',t=(j:string,e:string)=>ja?j:e;
 const [stopAck,setStopAck]=useState(false);
 const [draft,setDraft]=useState<Draft|null>(null),[options,setOptions]=useState<Options>({models:[],sizes:[]}),[input,setInput]=useState<Input>(blankInput),[step,setStep]=useState(0),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[directions,setDirections]=useState<Record<string,string>>({}),[accepted,setAccepted]=useState(false),[advance,setAdvance]=useState(false),[couponInput,setCouponInput]=useState(''),[contact,setContact]=useState<Contact>({displayName:'',email:'',termsAccepted:false,accommodationName:''}),[emailConfirm,setEmailConfirm]=useState(''),[simulation,setSimulation]=useState(false),[reconsentNeeded,setReconsentNeeded]=useState(false),[reconsentChecked,setReconsentChecked]=useState(false);
 const alive=useRef(true),ticket=useRef(0),inFlight=useRef(false),leaving=useRef(false);
 // CH-04A: the displayed step is reflected in browser history so Back/Forward move one
 // step instead of leaving the app. Only the step number (an allowlisted, non-secret
 // integer) ever goes into history.state -- never input, contact, tokens or booking data.
 // initializedRef distinguishes the initial mount's resume (which replaces the starting
 // entry, however far along a saved draft already is) from later genuine forward progress
 // within this session (which pushes a new entry).
 const initializedRef=useRef(false),draftRef=useRef<Draft|null>(null);
 // UIR-04: a step NUMBER is not a real-history ENTRY COUNT -- a direct visit/restore (the
 // mount effect below, or open()'s own initial replaceState) can jump the step value without
 // creating any new real browser entries. historyStackRef/historyPosRef instead track only
 // the real entries this mounted instance actually knows for certain, so backToStep never
 // guesses history.go()'s distance from arithmetic on step numbers alone.
 const historyStackRef=useRef<{step:number}[]>([{step:0}]),historyPosRef=useRef(0);
 // Set only when this exact mount landed on an entry that already carried one of our own
 // step numbers (a hard reload mid-navigation, not just a soft popstate, still preserves an
 // entry's own state -- observed live: history.go() across more than one entry can fall back
 // to a full document reload here). null means a genuine fresh visit, where open() below
 // should adopt the server's own maxForDraft outright to resume progress from a prior
 // session; a number means open() must instead clamp THAT requested step, never silently
 // overriding it with maxForDraft the way a fresh visit does.
 const initialRequestedStepRef=useRef<number|null>(null);
 // UX-3A: the unsaved-changes warning must reflect an edit the visitor actually made on the
 // step they are currently viewing, not just "current input differs from last saved input" --
 // that condition is also true for one render immediately after pushStep(1) advances past a
 // freshly-filled step 0, before anything on step 1 itself has been touched. touched is
 // cleared on every step change (a navigation, not an edit) and set only inside the handlers
 // that actually change a field's value.
 const [touched,setTouched]=useState(false);
 const [stepEntryInput,setStepEntryInput]=useState(()=>JSON.stringify(blankInput()));
 const liveRef=useRef({input,directions,advance,coupon:''});
 // savedInputJson: the last Input the server actually accepted (in memory only), null until the
 // server has confirmed one. It drives the unsaved-input warning and, since CH-04B, whether the
 // draft-scoped sessionStorage envelope (see takeDraftInput above) is kept or removed.
 const [savedInputJson,setSavedInputJson]=useState<string|null>(null);
 // UX-4A: UI-only presentation state -- which person's card is expanded when the group has
 // more than one person. Never read by computeMaxStep/contractSynced and never sent to the
 // server; the member data contract is unchanged.
 const [activePerson,setActivePerson]=useState(0);
 /** After a person card opens (user toggle or error navigation) and the other cards collapse, bring its summary
  * below the opaque fixed header (summary scroll-margin-top) once layout settles. Never moves focus. */
 const revealPerson=(n:number,then?:()=>void)=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
  const card=document.querySelector<HTMLElement>('details.guest-person-toggle[data-person="'+n+'"]'),header=document.querySelector('.st-hd')?.getBoundingClientRect().bottom??0;
  const top=card?.querySelector('summary')?.getBoundingClientRect().top;
  if(card&&top!==undefined&&(top<header||top>innerHeight))card.querySelector('summary')!.scrollIntoView({block:'start'});
  then?.();}));
 // CH-04B: true after this mount restored unsaved Input from the draft-scoped cache (status only).
 const [restoredNotice,setRestoredNotice]=useState(false);
 // Inline validation: a field's message appears only after it lost focus (shown) or after a forward
 // attempt on the current step (attempted), never while first typing; it disappears once corrected.
 const [shown,setShown]=useState<Record<string,boolean>>({}),[attempted,setAttempted]=useState(-1);
 const activePersonIdx=Math.min(activePerson,input.members.length-1);
 // UX3R-01: keep the authoritative "would a nav/close actually lose data" signal completely
 // separate from step-touched presentation state. unsavedInput alone drives guardNav/beforeunload
 // and must stay true across a step transition -- entering dates on step 0 and immediately
 // advancing to step 1 without saving is still real unsaved input. touched (reset on every step
 // change) only controls whether the visible banner is shown; it must never gate the actual
 // protection below.
 const unsavedInput=step<2&&JSON.stringify(input)!==(savedInputJson??JSON.stringify(blankInput()));
 const showUnsavedHint=touched&&unsavedInput&&JSON.stringify(input)!==stepEntryInput;
 // UIR-03 defense in depth: even if some other path ever let step 3 render with data that no
 // longer matches what the server actually holds for this draft, checkout must still refuse
 // to submit the old server contract as if it reflected newer, unsaved local choices.
 const contractSynced=!draft||((!draft.input||JSON.stringify(input)===JSON.stringify(draft.input))&&(!draft.selection||(JSON.stringify(directions)===JSON.stringify(draft.selection.directions)&&advance===draft.selection.wantAdvance&&normCoupon(couponInput)===normCoupon(draft.selection.couponCode))));
 useEffect(()=>{draftRef.current=draft;liveRef.current={input,directions,advance,coupon:couponInput};});
 useEffect(()=>{
  // Any mount that was not specifically caused by a Back/Forward action (Navigation Timing's
  // own 'back_forward' type -- covers both a real gesture and our own history.go() falling
  // back to a hard reload, observed live in this app) must start a brand new baseline and let
  // open() below adopt the server's own maxForDraft outright, EVEN IF history.state already
  // holds one of our old {step} objects. This covers two different cases that would otherwise
  // wrongly clamp to a stale step: a genuine fresh top-level visit ('navigate' -- a typed URL
  // or this harness's page.goto, where a browser can reuse/coalesce a joint session-history
  // entry across same-URL visits and leave a stale value behind here), and a same-URL
  // location.reload() after a context-changing action such as GuestRecovery's own recovery
  // flow ('reload' -- the freshly recovered server draft, not the pre-recovery step, must win).
  const navType=(performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming|undefined)?.type;
  const existing=history.state as {step?:number}|null;
  if(navType==='back_forward'&&typeof existing?.step==='number'){
   // Reusing an entry from before this mount (e.g. remounted after a reload landing
   // mid-history). Only this one entry is known for certain; it becomes our sole baseline
   // rather than assuming any further real entries exist behind it.
   initialRequestedStepRef.current=existing.step;
   historyStackRef.current=[{step:existing.step}];historyPosRef.current=0;
  }else{
   history.replaceState({step:0},'');historyStackRef.current=[{step:0}];historyPosRef.current=0;
  }
  const onPopState=(e:PopStateEvent)=>{
   const requested=typeof (e.state as {step?:number}|null)?.step==='number'?(e.state as {step:number}).step:0;
   const {input:li,directions:ld,advance:la,coupon:lc}=liveRef.current;
   const target=Math.min(Math.max(requested,0),computeMaxStep(draftRef.current,li,ld,la,lc));
   // Whatever real entry we just landed on becomes the new sole known baseline: after a
   // native Back/Forward we no longer assume anything about entries further back really
   // being ours, so a later backToStep falls back to a safe push instead of guessing.
   historyStackRef.current=[{step:target}];historyPosRef.current=0;
   setStepEntryInput(JSON.stringify(liveRef.current.input));setTouched(false);setStep(target);
  };
  window.addEventListener('popstate',onPopState);
  return()=>window.removeEventListener('popstate',onPopState);
 },[]);
 const open=useCallback((d:Draft)=>{
  // CH-04B: a cache belongs to exactly the current draft (another draft's is a different guest
  // context and is dropped); a locked or booked draft keeps none. Only the initial load of this
  // mount (a hard reload or new visit) may restore, and only under takeDraftInput's conditions.
  clearDraftInputs(client,d.locked||d.booking?undefined:d.id);
  const restored=!initializedRef.current?takeDraftInput(client,d):null;
  setDraft(d);const upgraded=upgradeInput(d.input);if(upgraded){setInput(upgraded);setSavedInputJson(JSON.stringify(d.input));}if(restored){setInput(restored);setRestoredNotice(true);}if(d.selection){setDirections(d.selection.directions);setAdvance(d.selection.wantAdvance);setCouponInput(d.selection.couponCode??'');if(d.selection.contact){setContact(d.selection.contact);setEmailConfirm(d.selection.contact.email);}}
  // Server state is authoritative, history is not: maxForDraft is the step this draft's own
  // data actually supports right now, computed against what local state will become right
  // after the setInput/setDirections/setAdvance calls above (the server's own field when the
  // draft provides one, otherwise whatever was already displayed) -- never a stale guess.
  // The step UI never renders before `draft` is set (see the {draft&&...} gate below), so
  // there is nothing to preserve from before this call. A genuine fresh visit (no requested
  // step recorded on this entry) always adopts maxForDraft outright, e.g. correctly resuming
  // progress from a prior session, or resetting to step 0 if this context has since been
  // invalidated (cookies cleared) and no longer supports any step. But if this mount landed
  // on an entry that already requested a specific step -- including via the hard-reload
  // fallback a multi-entry history.go() was observed to trigger in this app -- that request
  // is clamped against maxForDraft rather than silently overridden by it, so Back/Forward
  // (or an in-app back action) still reaches the step it actually asked for whenever the
  // server data still supports it.
  const {input:li,directions:ld,advance:la,coupon:lc}=liveRef.current;
  const maxForDraft=computeMaxStep(d,restored??d.input??li,d.selection?d.selection.directions:ld,d.selection?d.selection.wantAdvance:la,d.selection?(d.selection.couponCode??''):lc);
  if(!initializedRef.current){
   const requested=initialRequestedStepRef.current;
   const target=requested===null?maxForDraft:Math.min(Math.max(requested,0),maxForDraft);
   history.replaceState({step:target},'');historyStackRef.current=[{step:target}];historyPosRef.current=0;setStepEntryInput(JSON.stringify(liveRef.current.input));setTouched(false);setStep(target);
  }else if(maxForDraft>historyStackRef.current[historyPosRef.current]!.step){
   history.pushState({step:maxForDraft},'');historyStackRef.current=historyStackRef.current.slice(0,historyPosRef.current+1).concat({step:maxForDraft});historyPosRef.current++;setTouched(false);setStep(maxForDraft);
  }
  initializedRef.current=true;
  if(d.simulation!==undefined){setSimulation(d.simulation);if(d.simulation&&!productionCopy&&!d.selection?.contact){setContact(c=>c.displayName||c.email?c:{...c,displayName:'SYNTHETIC Guest',email:'synthetic-guest@example.invalid',accommodationName:'SYNTHETIC Lodge'});setEmailConfirm(v=>v||'synthetic-guest@example.invalid');}}
 },[productionCopy,client]);
 // Forward: only pushes a new entry when this is genuinely new progress (n beyond anything
 // already recorded in our own known stack). Back: always pushes a fresh entry too, rather
 // than retracing an existing one with history.go() -- go() was observed, live, to sometimes
 // fall back to a full reload that Navigation Timing reports as a plain 'reload', identical to
 // an unrelated same-URL location.reload() elsewhere in this app (GuestRecovery's own), making
 // the two impossible to tell apart from here; a go()-triggered instance of that fallback loses
 // the very step it was trying to retrace. Always pushing avoids relying on go() at all: no
 // guessed distance, no ambiguous reload to recover from, and the browser's own Back button
 // afterwards still correctly undoes exactly this step change, same as any other push here.
 function pushStep(n:number){if(n>historyStackRef.current[historyPosRef.current]!.step){history.pushState({step:n},'');historyStackRef.current=historyStackRef.current.slice(0,historyPosRef.current+1).concat({step:n});historyPosRef.current++;}setStepEntryInput(JSON.stringify(liveRef.current.input));setTouched(false);setAttempted(-1);setStep(n);}
 function backToStep(n:number){history.pushState({step:n},'');historyStackRef.current=historyStackRef.current.slice(0,historyPosRef.current+1).concat({step:n});historyPosRef.current++;setStepEntryInput(JSON.stringify(liveRef.current.input));setTouched(false);setAttempted(-1);setStep(n);}
 function editInput(fn:(i:Input)=>Input){setTouched(true);setInput(fn);}
 useEffect(()=>{alive.current=true;const n=++ticket.current;client.start().then(async()=>{const [d,o]=await Promise.all([client.request('/draft'),client.request('/options')]);if(alive.current&&n===ticket.current){open(d);setOptions(o);}}).catch(e=>{if(alive.current&&n===ticket.current)setMessage(e.message);});return()=>{alive.current=false;};},[open,client]);
 useEffect(()=>{clearStoredInput(client);},[client]);
 // CH-04B: keep the draft-scoped envelope exactly while step 0-1 Input is unsaved; remove it once the
 // server has the same Input (a successful save) or the draft is locked/booked.
 useEffect(()=>{if(!draft)return;if(draft.locked||draft.booking){clearDraftInputs(client);return;}
  if(unsavedInput)writeDraftInput(client,{schemaVersion:2,draftId:draft.id,baseRevision:draft.revision,baseServerInputFingerprint:inputFingerprint(draft.input),input});else removeDraftInput(client,draft.id);
 },[draft,input,unsavedInput,client]);
 // Auxiliary only, per CH-04B's scope: beforeunload is not guaranteed to fire (notably on
 // mobile), so this is a best-effort browser-native prompt for a real tab close/reload, not
 // a substitute for the in-app link guard below, which is the actual mechanism for the
 // cases this app controls (locale switch, closing the booking context).
 useEffect(()=>{const onBeforeUnload=(e:BeforeUnloadEvent)=>{if(unsavedInput&&!leaving.current){e.preventDefault();e.returnValue='';}};window.addEventListener('beforeunload',onBeforeUnload);return()=>window.removeEventListener('beforeunload',onBeforeUnload);},[unsavedInput]);
 function guardNav(e:React.MouseEvent){if(unsavedInput&&!window.confirm(t('保存されていない入力があります。移動すると内容が失われます。続けますか？','You have unsaved input. Leaving now will lose it. Continue?')))e.preventDefault();}
 async function run(fn:()=>Promise<Draft>){if(inFlight.current||leaving.current)return;inFlight.current=true;setBusy(true);const n=++ticket.current;try{const d=await fn();if(alive.current&&n===ticket.current&&!leaving.current){open(d);setMessage('');setRestoredNotice(false);}}catch(e){if(alive.current&&n===ticket.current){const code=(e as Error).message;if(code==='TERMS_REACCEPT_REQUIRED')setReconsentNeeded(true);if((e as {status?:number}).status===401){setDraft(null);setInput(blankInput());setDirections({});clearStoredInput(client);clearDraftInputs(client);setSavedInputJson(null);}setMessage(code);
  // The draft changed server-side; show its actual state. A read only -- nothing is resubmitted.
  if(REFRESH_ON_ERROR.has(code)){try{const fresh=await request('/draft');if(alive.current&&n===ticket.current)open(fresh);}catch{}}}}finally{inFlight.current=false;if(alive.current)setBusy(false);}}
 function member(n:number,patch:Partial<Member>){editInput(i=>({...i,members:i.members.map((m,j)=>j===n?{...m,...patch}:m)}));}
 function sport(n:number,s:string,items:string[]|null=null){const fields=profileFields(s,null,items);member(n,{items,sport:s,tier:s==='WEAR'?'STANDARD':'REGULAR',ski:fields.ski?blankSki():null,heightCm:null,footCm:null,poleSize:null,premiumModel:null,jacketSize:null,pantsSize:null,wearSport:s==='WEAR'?'SKI':null});}
 const sizes=(m:Member,f:string)=>{const list=options.sizes.filter(v=>v.family===f&&v.age===(m.adultAtStart?'ADULT':'KIDS')&&v.tier===(f.startsWith('WEAR_')?'STANDARD':m.tier));return f.startsWith('WEAR_')?byWearSize(list):list;};
 // R67: provisional pole capacity is property-wide (no store split); the server checks real availability.
 // Poles are never stock-limited (owner spec): always selectable.
 const itemsLabel=(m:Member)=>m.items?.length?t('単品','Individual')+' · '+m.items.map(f=>individualLabel(f)).join(' + '):sportLabel(m.sport);
 const boardChosen=(m:Member)=>!m.items||m.items.includes(m.sport);
 /** Toggle one individual item (V1.4): unique families of the member's sport, never empty. */
 function toggleItem(n:number,f:string){const m=input.members[n]!,cur=m.items??[],next=cur.includes(f)?cur.filter(x=>x!==f):[...cur,f];if(!next.length)return;const order=['SKI','SNOWBOARD','SKI_BOOT','SNOWBOARD_BOOT','POLE'];sport(n,m.sport,next.sort((a,b)=>order.indexOf(a)-order.indexOf(b)));}
 const premiumAvailable=(m:Member)=>options.models.some(p=>p.sport===m.sport);
 const individualLabel=(f:string)=>({SKI:t('スキー','Ski only'),SKI_BOOT:t('スキーブーツ','Ski boots'),SNOWBOARD:t('スノーボード','Snowboard only'),SNOWBOARD_BOOT:t('スノーボードブーツ','Snowboard boots'),POLE:t('ポール','Poles')} as Record<string,string>)[f]??f;
 const money=(n:unknown)=>yen(ja,typeof n==='number'?n:null);const errorText=(code:string)=>{const c=GUEST_ERROR_COPY[code];if(c)return ja?c.ja:c.en;return ja?'処理でエラーが発生しました。もう一度お試しください。':'Something went wrong. Please try again.';};// The server keeps one saved selection per prepared preview: re-choosing with a different coupon is refused (DRAFT_ALREADY_SELECTED),
 // so a change re-saves the same server input, re-previews and chooses again. If the new choice is refused, the previous selection
 // is restored so the screen keeps showing the last valid amounts.
 const chooseSelection=async(dirs:Record<string,string>,adv:boolean,code:string|null):Promise<Draft>=>{const d=draft!,prev=d.selection;const pick=(base:Draft,x:{directions:Record<string,string>;wantAdvance:boolean;code:string|null})=>request('/selection',{draftId:base.id,expectedRevision:base.revision,directions:x.directions,wantAdvance:x.wantAdvance,couponCode:x.code,acceptedModelPolicy:true}) as Promise<Draft>;
  const want={directions:dirs,wantAdvance:adv,code};
  if(!prev||!d.input)return pick(d,want);
  const same=JSON.stringify(prev.directions)===JSON.stringify(dirs)&&prev.wantAdvance===adv&&normCoupon(prev.couponCode)===normCoupon(code);if(same)return pick(d,want);
  const again=async(x:typeof want,base:Draft)=>{const saved=await request('/draft',{draftId:base.id,expectedRevision:base.revision,input:base.input}) as Draft;const previewed=await request('/preview',{draftId:saved.id,expectedRevision:saved.revision}) as Draft;return pick(previewed,x);};
  try{return await again(want,d);}catch(e){try{const fresh=await request('/draft') as Draft;open(fresh.selection&&fresh.preview?fresh:await again({directions:prev.directions,wantAdvance:prev.wantAdvance,code:normCoupon(prev.couponCode)||null},fresh));}catch{try{open(await request('/draft'));}catch{/* the error below is still shown */}}throw e;}};
 const couponBox=(review:boolean)=>{const saved=draft?.selection?normCoupon(draft.selection.couponCode):'';const applied=saved!==''&&normCoupon(couponInput)===saved;const base=review&&draft?.selection?{d:draft.selection.directions,a:draft.selection.wantAdvance}:{d:directions,a:advance};const locked=Boolean(draft?.booking||draft?.locked);return <div className="guest-coupon" data-testid="coupon-box" role="group" aria-label={t('クーポン','Coupon')}><label htmlFor="guest-coupon-input">{t('クーポンコード（お持ちの場合）','Coupon code (if you have one)')}</label><div className="guest-coupon-row"><input id="guest-coupon-input" name="coupon" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={64} value={couponInput} disabled={busy||locked||applied} onChange={e=>setCouponInput(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();if(!applied&&normCoupon(couponInput)&&!busy&&(!review||draft?.selection)){const go=()=>void run(()=>chooseSelection(base.d,base.a,normCoupon(couponInput)));if(review)go();else attempt(2,go);}}}}/>{applied?<button type="button" className="guest-secondary-button" disabled={busy||locked} onClick={()=>void run(()=>chooseSelection(base.d,base.a,null))}>{t('解除','Remove')}</button>:<button type="button" className="guest-secondary-button" disabled={busy||locked||!normCoupon(couponInput)||(review&&!draft?.selection)} onClick={()=>{const go=()=>void run(()=>chooseSelection(base.d,base.a,normCoupon(couponInput)));if(review)go();else attempt(2,go);}}>{t('適用','Apply')}</button>}</div>{applied&&<p role="status" className="guest-hint guest-coupon-applied" data-testid="coupon-applied">{t('クーポンを適用しました','Coupon applied')}: <strong>{saved}</strong></p>}{couponAdvanceFolded(advance,applied,draft?.estimate,Date.now())&&<p className="guest-hint" data-testid="coupon-advance-folded">{t('このクーポンは事前支払い5%OFFと併用できないため、クーポン割引のみを適用しています。','This coupon cannot be combined with the 5% advance discount, so only the coupon discount is applied.')}</p>}{couponErrorNode}</div>;};
 const couponErrorNode=COUPON_ERRORS.has(message)?<p role="alert" className="guest-alert guest-coupon-error" data-testid="coupon-error">{errorText(message)}</p>:null;const jstTime=(iso:string)=>jstDateTime(ja,iso);const storeLabel=(v:string)=>storeName(ja,v);const periodLabel=(p:Period)=>{const a=START_OPTIONS.find(([k])=>k===p.startAt),b=RETURN_OPTIONS.find(([k])=>k===p.returnBy);return (a?(ja?a[1]:a[2])+' '+p.startAt:'')+' → '+(b?(ja?b[1]:b[2]):'');};const sportLabel=(s:string)=>s==='SKI'?t('スキーセット','Ski set'):s==='SNOWBOARD'?t('スノーボードセット','Snowboard set'):s==='WEAR'?t('ウェアのみ','Wear only'):t('用品','Equipment');const tierLabel=(tr:string)=>tr==='REGULAR'?'Regular':tr==='PREMIUM'?'Premium':tr==='STANDARD'?t('スタンダード','Standard'):'—';const directionLabel=(d:string)=>d==='RECOMMENDED'?t('おすすめ','Recommended'):d==='SHORTER'?t('短め','Shorter'):d==='LONGER'?t('長め','Longer'):'';
 // Client-side checks mirror only the existing server contract (dates, per-person set completeness,
 // Premium model promise, jacket+pants as one wear set); the server remains the authority.
 // Confirmation copy is compared client-side only (trimmed, case-insensitive) and is never sent: the server contact shape is unchanged.
 const emailMatches=contact.email.trim().toLowerCase()===emailConfirm.trim().toLowerCase();
 const stopHit=(options.salesStops??[]).filter(x=>input.period.startDate&&input.period.endDate&&x.day>=input.period.startDate&&x.day<=input.period.endDate&&(x.store===input.pickupStore||x.store===input.returnStore));
 const stopDays=[...new Set(stopHit.map(x=>x.day))].map(d=>d.slice(5).replace('-','/')+'（'+[...new Set(stopHit.filter(x=>x.day===d).map(x=>STORE_LABEL[x.store]??x.store))].join('・')+'）').join('、');
 function stepErrors(n:number):Record<string,string>{const e:Record<string,string>={};
  if(n===0){
   // Sales stop (0062): the public cannot continue; staff continue only after ticking the acknowledgement.
   if(stopHit.length&&(!staff||!stopAck))e.salesStop=staff?t('売り止め日を含みます。確認のうえ、チェックを入れてください。','This period includes a stopped day. Tick the box to continue.'):t('選択した期間に受付停止日が含まれるため、予約できません。日程または店舗を変更してください。','The selected period includes a day when bookings are stopped. Change the dates or the station.');
   const {startDate,endDate,startAt,returnBy}=input.period,days=(Date.parse(endDate+'T00:00:00Z')-Date.parse(startDate+'T00:00:00Z'))/86400000+1;
   if(!startDate)e.startDate=t('利用開始日を選択してください。','Choose a start date.');
   if(!endDate)e.endDate=t('利用終了日を選択してください。','Choose an end date.');
   else if(startDate&&endDate<startDate)e.endDate=t('利用終了日は開始日以降にしてください。','The end date must be on or after the start date.');
   else if(days>10)e.endDate=t('利用期間は最大10日です。','The rental period must be no more than 10 days.');
   if(days===1&&startAt==='13:00'&&returnBy==='12:00')e.returnBy=t('午後から開始する日は17:00までの返却になります。','A rental starting in the afternoon is returned by 5:00 PM.');
  }
  if(n===1)input.members.forEach((m,j)=>{const k=(f:string)=>'m'+j+'-'+f,fields=profileFields(m.sport,null,m.items);
   if(m.sport!=='WEAR'){
    if(fields.height&&!(typeof m.heightCm==='number'&&Number.isInteger(m.heightCm)&&m.heightCm>=50&&m.heightCm<=250))e[k('height')]=t('身長は50〜250cmの整数で入力してください。','Enter a whole-number height from 50 to 250 cm.');
    if(fields.foot&&!(typeof m.footCm==='number'&&Number.isFinite(m.footCm)&&m.footCm>=5&&m.footCm<=50&&Math.abs(Math.round(m.footCm/0.1)-m.footCm/0.1)<=1e-10))e[k('foot')]=t('足サイズは5〜50cmの範囲で0.1cm単位で入力してください。','Enter a foot size from 5 to 50 cm in 0.1 cm increments.');
   }
   if(m.ski){const {weightKg,ageAtStart,skierType}=m.ski;
    if(!(typeof weightKg==='number'&&Number.isInteger(weightKg)&&weightKg>=5&&weightKg<=300))e[k('weight')]=t('体重は5〜300kgの整数で入力してください。','Enter a whole-number weight from 5 to 300 kg.');
    if(!(typeof ageAtStart==='number'&&Number.isInteger(ageAtStart)&&ageAtStart>=0&&ageAtStart<=120))e[k('age')]=t('開始日の年齢は0〜120歳の整数で入力してください。','Enter a whole-number age from 0 to 120 at the start date.');
    else if(m.adultAtStart!==(ageAtStart>=13))e[k('age')]=t('開始日の年齢に合わせて、13歳以上は大人、12歳以下は子供を選択してください。','Match the age category to the age at start: Adult for 13 or older, Child for 12 or younger.');
    if(!SKIER_TYPE_COPY.some(([v])=>v===skierType))e[k('skierType')]=t('ビンディング設定のため、滑り方を1つ選んでください。','Choose how you ski so the binding can be set.');

   }
   if(m.tier==='PREMIUM'&&(!premiumAvailable(m)||!m.premiumModel))e[k('model')]=t('Premiumではモデルを選択してください。','Choose a model to continue with Premium.');
   const wear=m.sport==='WEAR'||m.jacketSize!==null||m.pantsSize!==null;if(wear&&!m.jacketSize)e[k('jacket')]=t(m.sport==='WEAR'?'ジャケットのサイズを選択してください。':'ウェアは上下セットです。ジャケットのサイズも選択してください。',m.sport==='WEAR'?'Choose a jacket size.':'Wear is a jacket and pants set. Choose a jacket size too.');if(wear&&!m.pantsSize)e[k('pants')]=t(m.sport==='WEAR'?'パンツのサイズを選択してください。':'ウェアは上下セットです。パンツのサイズも選択してください。',m.sport==='WEAR'?'Choose a pants size.':'Wear is a jacket and pants set. Choose a pants size too.');
  });
  if(n===2&&draft?.preview){draft.preview.members.forEach((m,j)=>{if(!(input.members[j]?.items?.length===1&&input.members[j]?.items?.[0]==='POLE')&&!directions[m.key])e['c'+j]=t('長さを1つ選んでください。','Choose one length.');});if(!accepted)e.accepted=t('内容を確認したらチェックを入れてください。','Tick this box once you have checked the details.');}
  if(n===3){if(!contact.displayName.trim())e.name=t('お名前を入力してください。','Enter your name.');if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email))e.email=t('メールアドレスを正しく入力してください。','Enter a valid email address.');else if(!emailMatches)e.emailConfirm=emailConfirm.trim()?t('メールアドレスが一致しません。もう一度ご確認ください。','The email addresses do not match. Please check them again.'):t('確認のため、同じメールアドレスをもう一度入力してください。','Enter the same email address again to confirm it.');const stay=(contact.accommodationName??'').trim();if(!stay)e.accommodation=t('宿泊施設名を入力してください。宿泊しない場合は「宿泊なし（日帰り）」と入力してください。','Enter your accommodation name. If you are not staying overnight, enter "Not staying overnight (day trip)".');else if([...stay].length>120||/[\x00-\x1f\x7f]/.test(contact.accommodationName??''))e.accommodation=t('宿泊施設名は120文字以内で、改行などを含めずに入力してください。','Use up to 120 characters for the accommodation name, without line breaks.');if(!contact.termsAccepted)e.terms=t('内容に同意したらチェックを入れてください。','Tick this box to accept.');}
  return e;}
 const errors=draft?stepErrors(step):{};
 const reveal=(key:string)=>setShown(v=>v[key]?v:{...v,[key]:true});
 const errorFor=(key:string)=>(shown[key]||attempted===step)?errors[key]:undefined;
 // Visual required/optional marker (aria-hidden); required-ness itself is conveyed by aria-required.
 const flag=(required:boolean)=><span className={'guest-flag'+(required?' guest-flag--required':'')} aria-hidden="true">{required?t('必須','Required'):t('任意','Optional')}</span>;
 const fieldError=(key:string)=>{const m=errorFor(key);return m?<p className="guest-field-error" id={'guest-err-'+key}>{m}</p>:null;};
 const invalid=(key:string)=>errorFor(key)?{'aria-invalid':true as const,'aria-describedby':'guest-err-'+key}:{};
 /** A forward action: only runs when the current step has no error; otherwise shows every message and
  * moves focus to the first one. */
 function attempt(n:number,go:()=>void){const e=stepErrors(n),keys=Object.keys(e);if(!keys.length){go();return;}setAttempted(n);
  const first=keys[0]!,person=/^m(\d+)-/.exec(first);const focusFirst=()=>{const el=document.querySelector('[aria-describedby="guest-err-'+first+'"]') as HTMLElement|null;el?.focus();};if(person){setActivePerson(Number(person[1]));revealPerson(Number(person[1]),focusFirst);}else requestAnimationFrame(()=>requestAnimationFrame(focusFirst));}
 // CH-02: a raw booking/payment enum is never rendered; an unmapped value falls back to generic copy.
 const bookingStatusText=(s:string)=>{const c=BOOKING_STATE_COPY[s];return c?(ja?c.ja:c.en):t('予約の状態を確認しています','Checking the booking status');};const paymentStatusText=(s:string)=>{const c=PAYMENT_STATE_COPY[s];return c?(ja?c.ja:c.en):t('状態を確認しています','Checking the status');};
 const dateRange=(p:Input['period'])=>p.startDate===p.endDate?p.startDate:p.startDate+' → '+p.endDate;
 const confirmedBooking=['CONFIRMED_DEV','CONFIRMED'].includes(draft?.booking?.state??'');
 // Server-derived pre-booking states. NR-03: an expired/released HOLD or a failed stock reservation
 // is never payable; a changed price must be explicitly accepted before paying again (no blind retry).
 const holdEnded=Boolean(draft&&!draft.booking&&draft.hold&&draft.hold.state!=='ACTIVE');
 // A prepared but unpaid booking: DRAFT, no payment attempt and its HOLD still active.
 const unpaidDraft=Boolean(draft?.booking&&draft.booking.state==='DRAFT'&&draft.booking.payments.length===0&&draft.hold?.state==='ACTIVE');
 const stockFailed=Boolean(draft&&!draft.booking&&draft.locked&&!draft.hold);
 const priceChanged=Boolean(draft&&!draft.booking&&!holdEnded&&draft.priceReviewRequired&&draft.quote?.validity==='VALID_PRIVATE_ESTIMATE');
 const legalBlocked=Boolean(draft?.checkout)&&legal?.complete!==true;const payBlocked=!contractSynced||Boolean(draft?.priceReviewRequired)||holdEnded||stockFailed||legalBlocked;
 // A page restored from the back/forward cache after it was deliberately left is stale (its session or draft was closed):
 // load it fresh instead of showing it with every action blocked.
 useEffect(()=>{const onShow=(e:PageTransitionEvent)=>{if(e.persisted&&leaving.current)location.reload();};window.addEventListener('pageshow',onShow);return()=>window.removeEventListener('pageshow',onShow);},[]);
 // AVATAR-EXIT-01: leaving after the server has accepted the close (guest logout / staff restart succeeded). Only then is
 // `leaving` set: the unsaved-input beforeunload prompt is skipped for this explicit navigation (its handler still sees
 // the pre-close input; tests/public/guest-exit-ui.ts reproduced the prompt cancelling /ja after logout 200), run() opens
 // nothing more (the pre-close draft is not shown again) and starts no further action. A failed or unanswered request
 // throws before this point, so the input, its leave protection and the retry stay as they were.
 // Leave once the server has accepted the close. If the browser has not left after a few seconds (navigation stopped or
 // aborted), go there again with replace(): never a second logout/restart request, and nothing is re-enabled on the closed
 // draft meanwhile.
 function leave(path:string){leaving.current=true;const url=new URL(path,location.origin).href;location.assign(url);window.setTimeout(()=>{if(alive.current)location.replace(url);},6000);}
 function closeContext(){if(staff){void run(async()=>{const d=await request('/restart',{});leave('/staff/orders/new');return d;});return;}void run(async()=>{await request('/logout',{});setDraft(null);setInput(blankInput());setDirections({});clearStoredInput(client);clearDraftInputs(client);setRestoredNotice(false);setSavedInputJson(null);leave('/'+locale);return draft!;});}
 const checkoutBody=()=>({locale,draftId:draft!.id,expectedRevision:draft!.revision,reviewHash:draft!.reviewHash,contact:{displayName:contact.displayName,email:contact.email,termsAccepted:contact.termsAccepted,...(contact.accommodationName!==undefined?{accommodationName:contact.accommodationName.trim()}:{}),...(legal?.termsBundle?{terms:{version:legal.termsBundle.version,sha256:legal.termsBundle.sha256,locale}}:{})}});
 // The field name is the label's whole text, so exact label matching and the accessible name stay
 // unchanged; the required/optional marker is rendered outside the <label>, beside it.
 const label=(text:string)=><span className="guest-label-text">{text}</span>;
 const bound=<F extends 'startAt'|'returnBy'>(f:F,opts:readonly (readonly [Period[F],string,string])[],name:string)=><fieldset className="guest-field guest-bound" key={f} role="radiogroup" aria-label={name}><legend>{flag(true)}{label(name)}</legend><div className="guest-seg">{opts.map(([v,j,e])=><label key={v} className="guest-seg-o"><input type="radio" name={f} value={v} checked={input.period[f]===v} {...(f==='returnBy'?invalid('returnBy'):{})} onChange={()=>{if(f==='returnBy')reveal('returnBy');editInput(i=>({...i,period:{...i.period,[f]:v}}));}}/><span><b>{ja?j:e}</b>{!(ja?j:e).includes(v)&&<small>{v}</small>}</span></label>)}</div>{f==='returnBy'&&fieldError('returnBy')}</fieldset>;
 return <div className="public-shell guest-shell" lang={locale}>{!staff&&<PublicHeader locale={locale} page="book" guard={guardNav} context="BOOKING"/>}<main className="guest-main" id="main"><h1 className="guest-h1">{staff?t('新規予約','New order'):t('レンタル予約','Book rental')}</h1>{staff&&draft&&<StaffOrderCustomer locale={locale} stamp={staff.stamp} selected={draft.customerProfileId??null} locked={Boolean(draft.booking)} busy={busy} onSelect={customerId=>void run(()=>request('/customer',{draftId:draft.id,expectedRevision:draft.revision,customerId}))}/>}{draft&&!draft.checkout&&!productionCopy&&<p className="guest-preview-note">{t('開発プレビューです。架空の情報だけを使用してください。実決済・本番予約は行いません。','Development preview: use synthetic details only. No real payment or production booking.')}</p>}
 <ol className="guest-steps" aria-label={t('予約の流れ','Booking steps')}>{STEPS.map(([w,j,e],n)=><li key={n} aria-current={step===n?'step':undefined} className={n<step?'guest-step--done':undefined}><span className="guest-step-number" aria-hidden="true">{String(n+1).padStart(2,'0')}</span><span className="guest-step-w">{w}</span>{ja&&<span className="guest-step-j">{j}</span>}{!ja&&<span className="guest-step-j">{e}</span>}</li>)}</ol>
 {restoredNotice&&step<2&&<p role="status" className="guest-status">{t('未保存の入力を復元しました','Unsaved entries restored')}</p>}
 {showUnsavedHint&&<p role="status" className="guest-save-note">{t('入力内容は「候補と参考料金を確認」で保存されます。','Your entries are saved when you select “Review sizes and estimates”.')}</p>}
 {message&&!COUPON_ERRORS.has(message)&&<p role="alert" className="guest-alert">{errorText(message)}</p>}
 {!draft&&<p role="status">{t('予約用の画面を開いています…','Opening your booking workspace…')}</p>}
 {draft&&<>{step<3&&<fieldset disabled={busy||draft.locked}><legend>{t(STEPS[Math.min(step,2)]![1],STEPS[Math.min(step,2)]![2])}</legend>
 {step===0&&<><div className="guest-grid">
  <div className="guest-field">{flag(true)}<label>{label(t('利用開始日','Start date'))}<input type="date" aria-required="true" value={input.period.startDate} onBlur={()=>reveal('startDate')} {...invalid('startDate')} onChange={e=>editInput(i=>({...i,period:{...i.period,startDate:e.target.value,endDate:i.period.endDate&&i.period.endDate>=e.target.value?i.period.endDate:e.target.value}}))}/></label>{fieldError('startDate')}</div>
  {bound('startAt',START_OPTIONS,t('開始時間','Start time'))}
  <div className="guest-field">{flag(true)}<label>{label(t('利用終了日','End date'))}<input type="date" aria-required="true" min={input.period.startDate||undefined} value={input.period.endDate} onBlur={()=>reveal('endDate')} {...invalid('endDate')} onChange={e=>editInput(i=>({...i,period:{...i.period,endDate:e.target.value}}))}/></label>{fieldError('endDate')}</div>
  {bound('returnBy',RETURN_OPTIONS,t('返却時間','Return time'))}
  {(['pickupStore','returnStore'] as const).map(f=><div className="guest-field" key={f}>{flag(true)}<label>{label(f==='pickupStore'?t('受取店舗','Pickup store'):t('返却店舗','Return store'))}<select aria-label={f==='pickupStore'?t('受取店舗','Pickup store'):t('返却店舗','Return store')} value={input[f]} onChange={e=>editInput(i=>({...i,[f]:e.target.value}))}>{Object.entries(STORE_LABEL).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label></div>)}
  <StoreNotice ja={ja}/>
  {stopHit.length>0&&<div className="guest-field guest-salesstop">{staff?<><p className="guest-alert" role="alert">{t('この期間は売り止め日を含みます：','This period includes stopped days: ')}{stopDays}</p><label className="guest-choice"><input type="checkbox" checked={stopAck} onChange={e=>setStopAck(e.target.checked)} {...invalid('salesStop')}/>{t('売り止め日と承知のうえで予約を作成する','Create this booking even though it includes a stopped day')}</label>{fieldError('salesStop')}</>:<p className="guest-alert" role="alert" id="guest-err-salesStop">{t('次の日は受付を停止しています（臨時休業など）：','Bookings are stopped on these days (for example a temporary closure): ')}{stopDays}{t('。日程または店舗を変更してください。','. Change the dates or the station.')}</p>}</div>}
  <p className="guest-map-link"><a href={(ja?'/ja':'/en')+'/pickup-return#map'} target="_blank" rel="noopener">{t('STATION MAP（店舗の場所）','STATION MAP')} ↗</a></p>
 </div><div className="guest-actions guest-actions--sticky"><button className="guest-primary" onClick={()=>attempt(0,()=>pushStep(1))}>CONTINUE</button></div></>}
 {step===1&&<>
 <div className="guest-field guest-field--narrow">{flag(true)}<label>{label(t('利用人数','Group size'))}<input type="number" inputMode="numeric" min={1} max={20} value={input.members.length} onChange={e=>{const n=Number(e.target.value);if(Number.isInteger(n)&&n>0&&n<=20)editInput(i=>({...i,members:Array.from({length:n},(_,j)=>i.members[j]??blank(j+1))}));}}/></label></div>
 {input.members.map((m,n)=>{const k=(f:string)=>'m'+n+'-'+f,fields=profileFields(m.sport,null,m.items),wearRequired=m.sport==='WEAR'||m.jacketSize!==null||m.pantsSize!==null;const card=<article className="guest-person" key={m.key} aria-label={t('利用者','Person')+' '+(n+1)}><h2>{t('利用者','Person')} {n+1}</h2><div className="guest-grid">
  <div className="guest-field">{flag(true)}<label>{label(t('用品','Equipment'))}<select aria-label={t('用品','Equipment')} value={m.items?'INDIVIDUAL':m.sport} onChange={e=>e.target.value==='INDIVIDUAL'?sport(n,m.sport==='SNOWBOARD'?'SNOWBOARD':'SKI',[m.sport==='SNOWBOARD'?'SNOWBOARD':'SKI']):sport(n,e.target.value)}><option value="SKI">{t('スキーセット','Ski Set')}</option><option value="SNOWBOARD">{t('スノーボードセット','Snowboard Set')}</option><option value="INDIVIDUAL">{t('単品','Individual Items')}</option><option value="WEAR">{t('ウェア','Wear')}</option></select></label></div>
  {m.items&&<><div className="guest-field">{flag(true)}<label>{label(t('スポーツ','Sport'))}<select aria-label={t('スポーツ','Sport')} value={m.sport} onChange={e=>sport(n,e.target.value,[e.target.value])}><option value="SKI">{t('スキー','Ski')}</option><option value="SNOWBOARD">{t('スノーボード','Snowboard')}</option></select></label></div>
   <fieldset className="guest-field guest-items" aria-label={t('単品','Individual items')}><legend>{flag(true)}{label(t('単品（複数選択可）','Individual items (choose any)'))}</legend><div className="guest-toggles">{(m.sport==='SNOWBOARD'?[['SNOWBOARD','BOARD','ボード'],['SNOWBOARD_BOOT','BOOTS','ブーツ']]:[['SKI','SKIS','スキー板'],['SKI_BOOT','BOOTS','ブーツ'],['POLE','POLES','ポール']]).map(([f,w,j])=>{const on=!!m.items?.includes(f!),off=false;return <label key={f} className={'guest-toggle'+(on?' is-on':'')}><input type="checkbox" checked={on} disabled={off} onChange={()=>toggleItem(n,f!)}/><b>{w}</b><small>{off?t('現在予約できません','Unavailable'):ja?j:individualLabel(f!)}</small></label>;})}</div>{fieldError(k('item'))}</fieldset></>}
  <div className="guest-field">{flag(true)}<label>{label(t('年齢区分','Age category'))}<select aria-label={t('年齢区分','Age category')} value={m.adultAtStart?'ADULT':'KIDS'} onChange={e=>member(n,{adultAtStart:e.target.value==='ADULT',tier:m.sport==='WEAR'?'STANDARD':'REGULAR',poleSize:null,premiumModel:null,jacketSize:null,pantsSize:null})}><option value="ADULT">{t('大人','Adult')}</option><option value="KIDS">{t('子供','Child')}</option></select></label></div>
  {m.sport!=='WEAR'&&<>{boardChosen(m)&&<div className="guest-field">{flag(true)}<label>{label(t('プラン','Plan'))}<select aria-label={t('プラン','Plan')} value={m.tier} onChange={e=>member(n,{tier:e.target.value,premiumModel:null,poleSize:null})}><option value="REGULAR">Regular</option>{m.adultAtStart&&boardChosen(m)&&<option value="PREMIUM" disabled={!premiumAvailable(m)}>{premiumAvailable(m)?'Premium':t('Premium（準備中）','Premium — coming soon')}</option>}</select></label></div>}
   {fields.height&&<div className="guest-field">{flag(true)}<label>{label(t('身長（cm）','Height (cm)'))}<input type="number" inputMode="numeric" min={50} max={250} step={1} aria-required="true" value={m.heightCm??''} onBlur={()=>reveal(k('height'))} {...invalid(k('height'))} onChange={e=>member(n,{heightCm:num(e.target.value)})}/></label>{fieldError(k('height'))}</div>}
   {fields.foot&&<div className="guest-field">{flag(true)}<label>{label(t('足のサイズ（cm）','Foot size (cm)'))}<input type="number" inputMode="decimal" min={5} max={50} step={0.1} aria-required="true" value={m.footCm??''} onBlur={()=>reveal(k('foot'))} {...invalid(k('foot'))} onChange={e=>member(n,{footCm:num(e.target.value)})}/></label>{fieldError(k('foot'))}<p className="guest-hint guest-boot">{t('SALOMON RENTAL STATION ZAOでは、レンタルブーツは入力いただいた足のサイズ＋1.0cmを目安にご用意します。','At SALOMON RENTAL STATION ZAO, rental boots are prepared at about 1.0 cm above the foot length you enter.')}<br/>{t('在庫状況により、現地で別サイズへ交換できない場合があります。','Depending on stock, we may not be able to change to another size at the store.')}</p></div>}</>}
  {m.ski&&<><div className="guest-field">{flag(true)}<label>{label(t('体重（kg）','Weight (kg)'))}<input type="number" inputMode="numeric" min={5} max={300} step={1} aria-required="true" value={m.ski.weightKg??''} onBlur={()=>reveal(k('weight'))} {...invalid(k('weight'))} onChange={e=>member(n,{ski:{...m.ski!,weightKg:num(e.target.value)}})}/></label>{fieldError(k('weight'))}</div>
   <div className="guest-field">{flag(true)}<label>{label(t('年齢','Age at start'))}<input type="number" inputMode="numeric" min={0} max={120} step={1} aria-required="true" value={m.ski.ageAtStart??''} onBlur={()=>reveal(k('age'))} {...invalid(k('age'))} onChange={e=>member(n,{ski:{...m.ski!,ageAtStart:num(e.target.value)}})}/></label>{fieldError(k('age'))}</div>
   <fieldset className="guest-field guest-skier-type" role="radiogroup" aria-required="true" aria-label={t('滑り方（ビンディング設定用）','How you ski (for binding settings)')}><legend>{flag(true)}{label(t('滑り方（ビンディング設定用）','How you ski (for binding settings)'))}</legend><p className="guest-hint">{t('ビンディングの初期設定に使います。上達度ではなく、ふだんの滑り方に最も近いものを選んでください。','Used for the initial binding setting. Choose the one closest to how you usually ski, not your ability level.')}</p>{SKIER_TYPE_COPY.map(([v,j,e])=><label className="guest-choice" key={v}><input type="radio" name={m.key+'-skier-type'} value={v} checked={m.ski!.skierType===v} {...invalid(k('skierType'))} onChange={()=>{reveal(k('skierType'));member(n,{ski:{...m.ski!,skierType:v}});}}/>{t(j,e)}</label>)}{fieldError(k('skierType'))}</fieldset>
   </>}
  {m.sport==='SKI'&&(!m.items||m.items.includes('POLE'))&&<p className="guest-hint">{t('ストックは当日、店頭にてお客様の身長に合わせて適切な長さをお選びします。事前にサイズを確保する必要はございません。','Poles are chosen in the store on the day to suit your height. There is no need to reserve a size in advance.')}</p>}
  {m.tier==='PREMIUM'&&<div className="guest-field">{flag(true)}<label>{label(t('モデルとシーズン','Model and season'))}<select aria-label={t('モデルとシーズン','Model and season')} aria-required="true" value={m.premiumModel??''} onBlur={()=>reveal(k('model'))} {...invalid(k('model'))} onChange={e=>member(n,{premiumModel:e.target.value||null})}><option value="">{t('モデルを選択','Choose a model')}</option>{options.models.filter(p=>p.sport===m.sport).map(p=><option value={p.key} key={p.key}>{p.name} · {p.season} · {p.lengths.join(', ')}</option>)}</select>{!options.models.some(p=>p.sport===m.sport)&&<small>{t('現在選べるモデルはありません。','No models are available to select right now.')}</small>}</label>{fieldError(k('model'))}</div>}
  {m.sport==='WEAR'&&<div className="guest-field">{flag(true)}<label>{label(t('ウェアの用途','Wear sport'))}<select aria-label={t('ウェアの用途','Wear sport')} value={m.wearSport??'SKI'} onChange={e=>member(n,{wearSport:e.target.value})}><option value="SKI">{t('スキー','Ski')}</option><option value="SNOWBOARD">{t('スノーボード','Snowboard')}</option></select></label></div>}
  <div className="guest-wear-pair">{(['jacketSize','pantsSize'] as const).map((f,i)=>{const key=k(i===0?'jacket':'pants'),name=(i===0?t('ジャケット','Jacket'):t('パンツ','Pants'));return <div className="guest-field" key={f}>{flag(m.sport==='WEAR')}<label>{label(name)}<select aria-label={name} aria-required={wearRequired||undefined} value={m[f]??''} onBlur={()=>reveal(key)} {...invalid(key)} onChange={e=>member(n,{[f]:e.target.value||null})}><option value="">{t('選択なし','Not selected')}</option>{sizes(m,i===0?'WEAR_JACKET':'WEAR_PANTS').map(v=><option value={v.key} key={v.key}>{v.label}</option>)}</select></label>{fieldError(key)}</div>;})}</div>
  <p className="guest-hint guest-wear-colour">{WEAR_COLOR_NOTICE[locale]}</p>
 </div></article>;const personHasError=Object.keys(errors).some(e=>e.startsWith('m'+n+'-')&&errorFor(e));return input.members.length>1?<details className="guest-person-toggle" key={m.key} data-person={n} open={n===activePersonIdx} onToggle={e=>{if((e.currentTarget as HTMLDetailsElement).open&&n!==activePersonIdx){setActivePerson(n);revealPerson(n);}}}><summary>{t('利用者','Person')} {n+1} · {itemsLabel(m)}{personHasError&&<span className="guest-flag guest-flag--error">{t('要確認','Check')}</span>}</summary>{card}</details>:card;})}
 <div className="guest-actions"><button className="guest-secondary-button" onClick={()=>backToStep(0)}>{t('日程に戻る','Back to dates')}</button><button className="guest-primary" aria-busy={busy} onClick={()=>attempt(1,()=>void run(async()=>{const saved=await request('/draft',{draftId:draft.id,expectedRevision:draft.revision,input:{...input,contractVersion:'INTEGRATED_V1_4',members:input.members.map(m=>({...m,items:m.items??null,poleSize:null}))}});return request('/preview',{draftId:saved.id,expectedRevision:saved.revision});}))}>{t('候補と参考料金を確認','Review sizes and estimates')}</button></div></>}
 {step===2&&draft.preview&&<>{draft.preview.members.map((m,n)=><article className="guest-person" key={m.key} aria-label={t('利用者','Person')+' '+(n+1)}><h2>{t('利用者','Person')} {n+1}</h2><p>{t('参考料金','Estimate')}: {money(m.price?.totalJpy)}</p>{input.members[n]?.items?.length===1&&input.members[n]?.items?.[0]==='POLE'?<p className="guest-candidate-fixed">{t('身長に合わせてご用意します','Prepared to suit your height')}</p>:<><div className="guest-candidates" role="radiogroup" aria-label={t('利用者','Person')+' '+(n+1)} {...invalid('c'+n)}>{(['SHORTER','RECOMMENDED','LONGER'] as const).map(d=>{const c=m.candidates[d];return c&&<label className={'guest-candidate'+(d==='RECOMMENDED'?' guest-candidate--primary':'')} key={d}><input type="radio" name={m.key} checked={directions[m.key]===d} onChange={()=>setDirections(x=>({...x,[m.key]:d}))}/><span className="guest-candidate-label">{directionLabel(d)}</span>{c.fit&&<span className="guest-flag guest-flag--edge" data-fit={c.fit.kind}>{fitBadge(c.fit.kind,ja)}</span>}{c.lengthCm?<span className="guest-candidate-value">{c.sizeLabel??c.lengthCm+' cm'}</span>:<span className="guest-candidate-text">{t('上下サイズ確認','Wear sizes confirmed')}</span>}</label>;})}</div>{fieldError('c'+n)}{Object.values(m.candidates).some(c=>c?.fit)&&<p className="guest-hint guest-fit-notice" role="note" data-fit-notice>{fitNotice(ja)}</p>}{m.manualFit&&<p className="guest-hint guest-fit-notice guest-fit-notice--manual" role="alert" data-fit-manual>{fitManualNotice(ja)}</p>}</>}{m.reason&&m.reason!=='MANUAL_FIT_REQUIRED'&&<p className="guest-hint">{previewReasonText(ja,m.reason)}</p>}<GuestAvatarPreview key={draft.id+':'+draft.revision+':'+m.key} profile={draft.input?.members.find(person=>person.key===m.key)} offer={m} direction={(directions[m.key]??'RECOMMENDED') as Direction} locale={locale}/></article>)}
 <label className="guest-choice"><input type="checkbox" checked={accepted} {...invalid('accepted')} onChange={e=>setAccepted(e.target.checked)}/>{t('全員の内容を確認しました','I have checked everyone’s selections')}</label>{fieldError('accepted')}<label className="guest-choice"><input type="checkbox" checked={advance} onChange={e=>setAdvance(e.target.checked)}/>{t('事前に支払って5%OFFを利用する','Use the 5% advance payment discount')}</label>
 <p className="guest-hint">{t('前日15:00までのお支払いで5%OFF','5% off when paid by 3:00 PM (JST) the day before')}</p>{couponBox(false)}<div className="guest-actions"><button className="guest-secondary-button" onClick={()=>backToStep(1)}>{t('用品とサイズに戻る','Back to equipment')}</button><button className="guest-primary" aria-busy={busy} onClick={()=>attempt(2,()=>void run(()=>chooseSelection(directions,advance,normCoupon(couponInput)||null)))}>{t('全員分の最終確認へ','Review the whole group')}</button></div></>}
 {step===2&&!draft.preview&&<p>{t('候補の内容を読み込めませんでした。前の画面からやり直してください。','The candidates could not be loaded. Go back and try again.')}</p>}
 </fieldset>}
 {step===3&&<section className="guest-review" aria-label={t('全員分の確認','Group review')}><h2>{t('最終確認','Final review')}</h2>
 {draft.booking&&<div role="status" className="guest-result"><h3>{bookingStatusText(draft.booking.state)}</h3>{confirmedBooking&&<p className="guest-result-ref">{t('予約番号','Booking reference')} <strong>#{draft.booking.id.slice(0,8).toUpperCase()}</strong></p>}<p className="guest-result-total">{money(draft.booking.priceSnapshot.totalJpy)}</p>{confirmedBooking&&<dl className="guest-facts guest-result-facts"><div><dt>{t('受取','Pickup')}</dt><dd>{input.period.startDate} · {storeLabel(input.pickupStore)}</dd></div><div><dt>{t('返却','Return')}</dt><dd>{input.period.endDate} · {storeLabel(input.returnStore)}</dd></div></dl>}{confirmedBooking&&<p className="guest-result-mail">{t('登録メールアドレスへ予約確認メールを送信します。数分かかる場合があります。','We will send a booking confirmation email to your registered address. It may take a few minutes.')}</p>}{draft.booking.payments.map((p,n)=><p key={n}>{t('決済状況','Payment status')}: {paymentStatusText(p.state)}</p>)}{staff?<p><a href={'/staff/orders/'+encodeURIComponent(draft.booking.id)}>{t('注文の詳細を開く','Open the order')}</a></p>:confirmedBooking&&<SaveBookingAccess bookingId={draft.booking.id} locale={locale}/>}{draft.booking.qrImage&&<picture><img src={draft.booking.qrImage} width={240} height={240} alt={draft.booking.state==='CONFIRMED_DEV'&&!productionCopy?t('開発予約QR','Development booking QR'):t('予約QR','Booking QR')}/></picture>}{!['CONFIRMED_DEV','CONFIRMED','CANCELLED'].includes(draft.booking.state)&&<button disabled={busy} onClick={()=>void run(()=>request('/reconcile',{}))}>{t('決済状況を更新','Check for a payment update')}</button>}</div>}
 {!staff&&draft.booking&&!['COMPLETED_DEV','COMPLETED'].includes(draft.booking.state)&&<BookingCancellation locale={locale} status={draft.booking.cancellation} onCancelled={async()=>{await run(()=>request('/draft'));}}/>}
 {(()=>{const body=<>
  {!draft.locked&&<button className="guest-secondary-button" disabled={busy} onClick={()=>backToStep(1)}>{t('内容を変更','Change details')}</button>}
  {draft.estimate&&<dl className="guest-price"><dt>{t('小計','Subtotal')}</dt><dd>{money(draft.estimate.subtotalJpy)}</dd>{Boolean(draft.estimate.bundleDiscountJpy)&&<><dt>{t('ウェアセット割引','Wear set discount')}</dt><dd className="guest-price-discount">{discountYen(ja,draft.estimate.bundleDiscountJpy)}</dd></>}{Boolean(draft.estimate.couponDiscountJpy)&&<><dt data-testid="price-coupon">{t('クーポン割引','Coupon discount')}{draft.estimate.coupon?.code?' ('+draft.estimate.coupon.code+')':''}</dt><dd className="guest-price-discount">{discountYen(ja,draft.estimate.couponDiscountJpy)}</dd></>}{Boolean(draft.estimate.advanceDiscountJpy)&&<><dt>{t('事前決済割引','Advance payment discount')}</dt><dd className="guest-price-discount">{discountYen(ja,draft.estimate.advanceDiscountJpy)}</dd></>}<dt>{t('お支払い金額（税込）','Total to pay (tax included)')}</dt><dd><strong>{money(draft.estimate.totalJpy)}</strong></dd></dl>}
  {!draft.booking&&!draft.locked&&draft.estimate&&couponBox(true)}
  {draft.booking&&<p>{t('予約番号','Booking reference')}: <strong>#{draft.booking.id.slice(0,8).toUpperCase()}</strong></p>}
  <dl className="guest-facts"><div><dt>{t('日程','Dates')}</dt><dd>{dateRange(input.period)} · {periodLabel(input.period)}</dd></div><div><dt>{t('受取店舗','Pickup store')}</dt><dd>{storeLabel(input.pickupStore)}</dd></div><div><dt>{t('返却店舗','Return store')}</dt><dd>{storeLabel(input.returnStore)}</dd></div><div><dt>{t('人数','People')}</dt><dd>{ja?input.members.length+'名':input.members.length+(input.members.length===1?' person':' people')}</dd></div></dl>
  <div className="guest-review-people">{input.members.map((m,n)=>{const dir=directions[m.key]??'',cand=draft.preview?.members[n]?.candidates[dir],length=cand?.lengthCm,jacket=options.sizes.find(v=>v.key===m.jacketSize)?.label,pants=options.sizes.find(v=>v.key===m.pantsSize)?.label;return <article key={m.key}><h3>{t('利用者','Person')} {n+1} · {itemsLabel(m)}{boardChosen(m)?' · '+tierLabel(m.tier):''}</h3><dl className="guest-facts guest-facts--compact">{m.sport!=='WEAR'&&!(m.items?.length===1&&m.items[0]==='POLE')&&<div><dt>{m.items&&!m.items.includes(m.sport)?t('ブーツサイズ','Boot size'):t('長さ','Length')}</dt><dd>{length?(cand?.sizeLabel??length+' cm')+(dir?'（'+directionLabel(dir)+'）':''):'—'}{cand?.fit&&<><br/><span className="guest-flag guest-flag--edge" data-fit={cand.fit.kind}>{fitBadge(cand.fit.kind,ja)}</span><span className="guest-hint guest-fit-notice" data-fit-notice> {fitNotice(ja)}</span></>}</dd></div>}{m.sport!=='WEAR'&&<div><dt>{t('モデル','Model')}</dt><dd>{options.models.find(p=>p.key===m.premiumModel)?[options.models.find(p=>p.key===m.premiumModel)!.name,options.models.find(p=>p.key===m.premiumModel)!.season].join(' · '):t('モデル指定なし','No specific model')}</dd></div>}{m.sport==='SKI'&&(!m.items||m.items.includes('POLE'))&&<div><dt>{t('ポール','Poles')}</dt><dd>{(m.items?.length===1&&m.items[0]==='POLE')?t('身長に合わせてご用意します','Prepared to suit your height'):t('お客様に合わせて最適な長さをご用意します。','We’ll prepare the most suitable length for you.')}</dd></div>}<div><dt>{t('ウェア','Wear')}</dt><dd>{jacket||pants?[jacket,pants].filter(Boolean).join(' / '):t('ウェアの選択なし','No wear selected')}</dd></div></dl>{(jacket||pants)&&<p className="guest-hint guest-wear-colour">{WEAR_COLOR_NOTICE[locale]}</p>}</article>;})}</div>
  <p className="guest-hint">{t('お支払い前に、日程と全員の用品をご確認ください。','Check the dates and everyone’s equipment before paying.')}</p>{legalBlocked&&<p role="status" className="guest-alert">{t('利用規約などの公開準備中のため、現在はお支払いいただけません。','Payment is not available yet while the terms and policies are being prepared for publication.')}</p>}<small className="guest-note">{legal?.complete||productionCopy?t('表示料金はすべて税込です。','All prices include Japanese consumption tax.'):t('表示料金はすべて税込です。利用規約は公開前確認中です。','All prices include Japanese consumption tax. Terms of use remain under review before launch.')}</small>
  {priceChanged&&<section className="guest-attention" aria-label={t('料金の更新','Price update')}><h3>{t('料金が更新されました','The price has changed')}</h3><p>{t('お支払い前に、新しい合計金額をご確認ください。','Please check the new total before paying.')}</p><dl className="guest-price-change"><dt>{t('前回の参考総額','Previous estimate')}</dt><dd>{money(draft.estimate?.totalJpy)}</dd><dt>{t('新しい合計金額（税込）','New total (tax included)')}</dt><dd><strong>{money(draft.quote!.snapshot.totalJpy)}</strong></dd></dl><button className="guest-primary" disabled={busy} onClick={()=>void run(()=>request('/accept-price',{draftId:draft.id,expectedRevision:draft.revision,snapshotSha256:draft.quote!.snapshotSha256}))}>{t('新しい料金を確認して続ける','Review the new price and continue')}</button></section>}
  {(holdEnded||stockFailed)&&<section className="guest-attention" aria-label={t('予約を続けられません','This booking cannot continue')}><h3>{holdEnded?t('在庫の確保期限が切れました','The stock reservation has expired'):t('在庫を確保できませんでした','Stock could not be reserved')}</h3><p>{holdEnded?t('この内容ではお支払いできません。この予約画面を閉じて、条件を確認してから最初からやり直してください。','This selection can no longer be paid for. Close this booking screen, check the conditions and start again.'):t('選択した条件では在庫を確保できなかったか、条件が変わりました。この内容ではお支払いできません。この予約画面を閉じて、用品・サイズ・日程を見直してやり直してください。','Stock could not be reserved for this selection, or the conditions changed. It can no longer be paid for. Close this booking screen and start again, reviewing the equipment, sizes or dates.')}</p><button className="guest-primary" disabled={busy} onClick={closeContext}>{t('最初から予約をやり直す','Start the booking again')}</button></section>}
  {!draft.booking&&draft.estimate&&!holdEnded&&!stockFailed&&<section className="guest-pay-summary" aria-label={t('お支払い前の確認','Before you pay')}><h3>{t('お支払い前の確認','Before you pay')}</h3><dl>
   <div><dt>{t('日程','Dates')}</dt><dd>{dateRange(input.period)} · {periodLabel(input.period)}</dd></div>
   <div><dt>{t('受取 → 返却','Pickup → return')}</dt><dd>{storeLabel(input.pickupStore)} → {storeLabel(input.returnStore)}</dd></div>
   <div><dt>{t('利用者・用品','People and equipment')}</dt><dd><ul>{input.members.map((m,n)=><li key={m.key}>{t('利用者','Person')} {n+1}: {itemsLabel(m)}{boardChosen(m)?' · '+tierLabel(m.tier):''}</li>)}</ul></dd></div>
   {Boolean(draft.estimate.couponDiscountJpy)&&<div><dt>{t('クーポン割引','Coupon discount')}</dt><dd>{discountYen(ja,draft.estimate.couponDiscountJpy)}</dd></div>}
   <div className="guest-pay-summary-total"><dt>{t('お支払い合計（税込）','Total (tax included)')}</dt><dd>{money(draft.estimate.totalJpy)}</dd></div>
  </dl></section>}
  {!draft.booking&&!holdEnded&&!stockFailed&&<div className="guest-contact"><div className="guest-field">{flag(true)}<label>{label(draft.checkout||productionCopy?t('お名前','Name'):t('お名前（架空）','Name (synthetic)'))}<input autoComplete="name" aria-required="true" value={contact.displayName} disabled={busy||draft.locked} onBlur={()=>reveal('name')} {...invalid('name')} onChange={e=>setContact(c=>({...c,displayName:e.target.value}))}/></label>{fieldError('name')}</div><div className="guest-field">{flag(true)}<label>{label(draft.checkout||productionCopy?t('メール','Email'):t('メール（架空）','Email (synthetic)'))}<input type="email" inputMode="email" autoComplete="email" aria-required="true" value={contact.email} disabled={busy||draft.locked} onBlur={()=>reveal('email')} {...invalid('email')} onChange={e=>setContact(c=>({...c,email:e.target.value}))}/></label>{fieldError('email')}</div><div className="guest-field">{flag(true)}<label>{label(draft.checkout||productionCopy?t('メール（確認用）','Confirm email'):t('メール（確認用・架空）','Confirm email (synthetic)'))}<input type="email" inputMode="email" autoComplete="email" aria-required="true" value={emailConfirm} disabled={busy||draft.locked} onBlur={()=>reveal('emailConfirm')} {...invalid('emailConfirm')} onChange={e=>setEmailConfirm(e.target.value)}/></label>{fieldError('emailConfirm')}</div><div className="guest-field">{flag(true)}<label>{label(draft.checkout||productionCopy?t('宿泊施設名','Accommodation Name'):t('宿泊施設名（架空）','Accommodation Name (synthetic)'))}<input autoComplete="off" aria-required="true" maxLength={120} value={contact.accommodationName??''} disabled={busy||draft.locked} onBlur={()=>reveal('accommodation')} {...invalid('accommodation')} aria-describedby={errorFor('accommodation')?'guest-err-accommodation guest-accommodation-hint':'guest-accommodation-hint'} onChange={e=>setContact(c=>({...c,accommodationName:e.target.value}))}/></label><p className="guest-hint" id="guest-accommodation-hint">{t('ご滞在の宿泊施設名（例：蔵王温泉のホテル・旅館・民宿名）。宿泊しない場合は「宿泊なし（日帰り）」と入力してください。','Where you are staying (e.g. a hotel, ryokan or guesthouse in Zao Onsen). If you are not staying overnight, enter "Not staying overnight (day trip)".')}</p>{fieldError('accommodation')}</div><p className="guest-hint">{t('予約確認メール、予約確認ページを開くための確認コード、予約に関する重要なお知らせをこのアドレスへお送りします。','We send your booking confirmation, the code to reopen your booking page and important booking notices to this address.')}</p>{(draft.checkout||productionCopy)&&<ul className="guest-terms-key" aria-label={t('重要な条件','Key conditions')}><li>{t('利用開始の48時間前まで（ちょうど48時間前を含む）のキャンセルは全額返金。それ以降は自動返金の対象外です。','Full refund for cancellations received at least 48 hours before the rental starts (exactly 48 hours included); no automatic refund after that.')}</li><li>{t('お客様に責任のある破損・紛失・盗難は、修理実費（小売価格の50%が上限）または時価と実損の低い額が上限のご負担です。','Damage, loss or theft for which you are responsible is charged at the actual repair cost (capped at 50% of retail price) or, if irreparable, at most the lower of fair value and our actual loss.')}</li><li>{t('利用開始後は、天候・リフト運休・未使用時間・早期返却による返金はありません（当店が用具を提供できない場合を除く）。','Once the rental has started, there is no refund for weather, lift closures, unused time or early return, unless we cannot provide the equipment as agreed.')}</li></ul>}<label className="guest-choice"><input type="checkbox" checked={contact.termsAccepted} disabled={busy||draft.locked} {...invalid('terms')} onChange={e=>setContact(c=>({...c,termsAccepted:e.target.checked}))}/>{draft.checkout||productionCopy?t('利用規約とキャンセル・返金条件を確認し、破損・紛失時の負担を含めて同意します。','I have read and agree to the Rental Terms and Cancellation and Refund Policy, including my responsibilities for damage and loss.'):t('合成データによる開発確認であることを確認','I understand this is a synthetic development preview')}</label>{(draft.checkout||productionCopy)&&(legal?.terms||legal?.cancellation)&&<p className="guest-hint">{legal?.terms&&<a href={legal.terms} target="_blank" rel="noopener">{t('利用規約（全文）','Rental Terms (full text)')}</a>}{legal?.terms&&legal?.cancellation&&' · '}{legal?.cancellation&&<a href={legal.cancellation} target="_blank" rel="noopener">{t('キャンセル・返金規定（全文）','Cancellation and Refund Policy (full text)')}</a>}</p>}{fieldError('terms')}</div>}
  {!draft.booking&&!draft.checkout&&!holdEnded&&!stockFailed&&<button className="guest-cta-sticky guest-primary" aria-busy={busy} disabled={busy||!simulation||payBlocked} onClick={()=>attempt(3,()=>void run(()=>request('/checkout',checkoutBody())))}>{busy?t('処理しています…','Working…'):productionCopy?t('支払いへ進む','Continue to payment'):draft.locked?t('この内容でもう一度支払う（開発用決済）','Pay again with these details (test payment)'):t('この内容で支払う（開発用決済）','Pay with these details (test payment)')}</button>}{!contractSynced&&<p role="status">{t('内容が変更されています。前の画面からもう一度選択し直し、最新の内容で確認してください。','Your selections changed. Go back and choose again so the review matches your latest choices.')}</p>}{busy&&<p role="status">{t('処理中です。しばらくそのままお待ちください。','Working. Please wait, do not press again.')}</p>}{!simulation&&!draft.checkout&&<p>{t('この環境では決済接続が未設定です。','Payment is not connected in this environment.')}</p>}
  {draft.checkout&&!draft.booking&&draft.estimate&&!holdEnded&&!stockFailed&&contact.email&&!emailMatches&&<p role="status" className="guest-hint">{t('確認用のメールアドレスが一致すると、お支払いへ進めます。','Payment becomes available once both email addresses match.')}</p>}{draft.checkout&&!draft.booking&&draft.estimate&&!holdEnded&&!stockFailed&&!(contact.accommodationName??'').trim()&&<p role="status" className="guest-hint">{t('宿泊施設名を入力すると、お支払いへ進めます。','Payment becomes available once you enter your accommodation name.')}</p>}{draft.checkout&&!draft.booking&&draft.estimate&&!holdEnded&&!stockFailed&&<SquareCardPayment applicationId={draft.checkout.applicationId} locationId={draft.checkout.locations[input.pickupStore]!} amountJpy={draft.estimate.totalJpy} email={contact.email} locale={locale} disabled={busy||!contact.termsAccepted||!contact.displayName.trim()||!contact.email||!emailMatches||!(contact.accommodationName??'').trim()||payBlocked} onPay={async paymentSource=>{await run(()=>request('/checkout',{...checkoutBody(),paymentSource}));}}/>}
  {/* An unpaid DRAFT booking (no payment attempt) whose recorded terms are outdated: explicit re-consent, then pay. Never
      implicit; a booking with any attempt, or an inactive HOLD, is not offered this (the server refuses it as well). */}
  {draft.checkout&&unpaidDraft&&<section className="guest-panel" aria-labelledby="guest-unpaid-draft"><h3 id="guest-unpaid-draft">{t('お支払いが完了していない予約','Booking awaiting payment')}</h3>
   {(reconsentNeeded||draft.booking!.termsReconsentRequired===true)&&legal?.termsBundle&&<div role="group" aria-label={t('最新の規約への同意','Accept the current terms')}>
    <p>{t('この予約の作成後に利用規約が更新されました。お支払いの前に、最新の利用規約とキャンセル・返金規定を確認して同意してください。予約内容と金額は変わりません。','The rental terms were updated after this booking was created. Before paying, review and accept the current Rental Terms and Cancellation and Refund Policy. Your booking details and total do not change.')}</p>
    <p>{legal.terms&&<a href={legal.terms} target="_blank" rel="noopener">{t('利用規約（全文）','Rental Terms (full text)')}</a>}{legal.cancellation&&<> · <a href={legal.cancellation} target="_blank" rel="noopener">{t('キャンセル・返金規定（全文）','Cancellation and Refund Policy (full text)')}</a></>}</p>
    <label><input type="checkbox" checked={reconsentChecked} onChange={e=>setReconsentChecked(e.target.checked)}/> {t('最新の利用規約とキャンセル・返金規定に同意します','I accept the current Rental Terms and Cancellation and Refund Policy')}</label>
    <button className="guest-primary" disabled={busy||!reconsentChecked} onClick={()=>void run(async()=>{const d=await request('/reconsent',{draftId:draft.id,expectedRevision:draft.revision,termsAccepted:true,terms:{version:legal.termsBundle!.version,sha256:legal.termsBundle!.sha256,locale}});setReconsentNeeded(false);setReconsentChecked(false);return d;})}>{t('同意して支払いへ進む','Accept and continue to payment')}</button>
   </div>}
   {!reconsentNeeded&&draft.booking!.termsReconsentRequired!==true&&draft.estimate&&<SquareCardPayment applicationId={draft.checkout.applicationId} locationId={draft.checkout.locations[input.pickupStore]!} amountJpy={draft.estimate.totalJpy} email={contact.email} locale={locale} disabled={busy||!contact.displayName.trim()||!contact.email} onPay={async paymentSource=>{await run(()=>request('/checkout',{...checkoutBody(),paymentSource}));}}/>}
  </section>}
  {draft.hold&&(confirmedBooking?<p className="guest-hint">{t('予約確定済みのため、ご利用期間の在庫は確保されています。','Your booking is confirmed, so stock is reserved for your rental period.')}</p>:draft.hold.state==='ACTIVE'&&!draft.booking&&<p className="guest-hint">{t('在庫の確保期限','Stock reserved until')}: <time dateTime={draft.hold.expiresAt}>{jstTime(draft.hold.expiresAt)}</time></p>)}{draft.quote&&!draft.booking&&<p className="guest-hint">{t('保存済みの見積','Saved estimate')}: {money(draft.quote.snapshot.totalJpy)} / {quoteValidityText(ja,draft.quote.validity)}</p>}</>;
 return draft.booking?<details className="guest-secondary"><summary>{t('予約内容の詳細','Booking details')}</summary>{body}</details>:body;})()}
 </section>}
 <div className="guest-footer-actions"><button className="guest-secondary-button" disabled={busy} onClick={()=>void run(()=>request('/draft'))}>{t('最新の内容を確認','Refresh details')}</button><button className="guest-secondary-button" disabled={busy} onClick={closeContext}>{staff?t('新しい注文を始める','Start a new order'):t('この予約画面を閉じる','Close this booking screen')}</button></div>
 </>}</main>{!staff&&<details className="guest-secondary guest-main"><summary>{t('予約をお持ちの方はこちら','Already have a booking?')}</summary><GuestRecovery locale={locale}/></details>}</div>;
}
