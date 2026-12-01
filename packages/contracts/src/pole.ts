/** Owner-approved alpine starting point; the technician confirms the physical fit. */
export function suggestPole(heightCm:number,knownSizes:number[]=[]){
 if(!Number.isFinite(heightCm)||heightCm<50||heightCm>250)return null;
 const target=heightCm*0.7,sizes=[...new Set(knownSizes.filter(n=>Number.isFinite(n)&&n>0))];
 // Equal distance chooses the shorter pole, independent of catalogue order.
 return sizes.length?sizes.sort((a,b)=>Math.abs(a-target)-Math.abs(b-target)||a-b)[0]!:Math.round(target/5)*5;
}

/** Staff-only guide for choosing a pole in the store (never used for availability or claims): adult/general ski 67-70 % of the height, kids 70-73 %, whole cm. */
export function poleGuideRange(heightCm:number,kids:boolean):{loCm:number;hiCm:number}|null{
 if(!Number.isFinite(heightCm)||heightCm<=0)return null;
 const [lo,hi]=kids?[0.70,0.73]:[0.67,0.70];
 return {loCm:Math.round(heightCm*lo),hiCm:Math.round(heightCm*hi)};
}
