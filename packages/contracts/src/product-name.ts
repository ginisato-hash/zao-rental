const SPORT:Record<string,[string,string]>={SKI:['スキー','Ski'],SNOWBOARD:['スノーボード','Snowboard']};
const KIND:Record<string,[string,string]>={SET:['セット','set'],EQUIPMENT_ONLY:['板のみ','equipment only'],BOOTS_ONLY:['ブーツのみ','boots only'],POLES_ONLY:['ポールのみ','poles only']};
const AGE:Record<string,[string,string]>={ADULT:['大人','Adult'],KIDS:['キッズ','Kids']};
const TIER:Record<string,[string,string]>={REGULAR:['レギュラー','Regular'],PREMIUM:['プレミアム','Premium'],STANDARD:['スタンダード','Standard']};
/** Display names of a price-book product key (derived from the key's own structure; an unknown key is shown as itself, never guessed). */
export function productName(key:string):{ja:string;en:string}{
 const w=/^WEAR_SET_(ADULT|KIDS)$/.exec(key);if(w)return {ja:`ウェアセット（${AGE[w[1]!]![0]}）`,en:`Wear set (${AGE[w[1]!]![1]})`};
 const m=/^(SKI|SNOWBOARD)_(SET|EQUIPMENT_ONLY|BOOTS_ONLY|POLES_ONLY)_(ADULT|KIDS)_(REGULAR|PREMIUM|STANDARD)$/.exec(key);
 if(!m)return {ja:key,en:key};
 const [,s,k,a,t]=m as unknown as [string,string,string,string,string];
 const sp=SPORT[s]!,kd=KIND[k]!,ag=AGE[a]!,tr=TIER[t]!;
 return {ja:`${sp[0]}${kd[0]}（${ag[0]}・${tr[0]}）`,en:`${sp[1]} ${kd[1]} (${ag[1]}, ${tr[1]})`};
}
