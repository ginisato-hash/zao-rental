import {STORE_DISPLAY_NAMES} from '../../../../packages/contracts/src/store-display';

/** Store-choice guidance shown at booking time (Owner 2026-12-01). Wording is exact; do not paraphrase. */
export const STORE_NOTICE_TEXT={
 ja:{
  parkingHeading:'駐車場について',
  parking:'両ステーションとも、レンタル用品の受け取り・返却時の一時駐車は可能ですが、専用駐車場はございません。',
  recommend:{MOUNTAIN_BASE:'HOTEL JURINにご宿泊のお客様におすすめです。',ONSEN_BASE:'その他のお客様におすすめです。'},
 },
 en:{
  parkingHeading:'Parking',
  parking:'At both stations, temporary parking for picking up and returning rental gear is possible, but there is no dedicated parking lot.',
  recommend:{MOUNTAIN_BASE:'Recommended for guests staying at HOTEL JURIN.',ONSEN_BASE:'Recommended for all other guests.'},
 },
} as const;

/** Recommendation per station plus the parking notice, rendered once beside the pickup/return store choices. */
export function StoreNotice({ja}:{ja:boolean}){
 const x=ja?STORE_NOTICE_TEXT.ja:STORE_NOTICE_TEXT.en;
 return <div className="guest-store-notice" data-testid="store-notice">
  <ul className="guest-store-reco">{(['MOUNTAIN_BASE','ONSEN_BASE'] as const).map(s=><li key={s} data-store={s}><strong>{STORE_DISPLAY_NAMES[s]}</strong> {x.recommend[s]}</li>)}</ul>
  <section aria-label={x.parkingHeading}><h3 className="guest-store-parking-h">{x.parkingHeading}</h3><p className="guest-store-parking">{x.parking}</p></section>
 </div>;
}
