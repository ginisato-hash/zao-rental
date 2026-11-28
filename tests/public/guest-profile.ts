import type {Locator,Page} from '@playwright/test';
/** Explicitly enters the body/safety values a guest must type (the form no longer starts with any). Fields the test already set are kept. */
export type GuestProfile={heightCm?:number;footCm?:number;weightKg?:number;ageAtStart?:number;skierType?:'TYPE_I'|'TYPE_II'|'TYPE_III'};
export const skierTypeName=(locale:'ja'|'en',type:NonNullable<GuestProfile['skierType']>)=>new RegExp('^'+(locale==='ja'?{TYPE_I:'タイプI：',TYPE_II:'タイプII：',TYPE_III:'タイプIII：'}:{TYPE_I:'Type I:',TYPE_II:'Type II:',TYPE_III:'Type III:'})[type]);
export async function fillGuestProfile(scope:Page|Locator,locale:'ja'|'en'='ja',values:GuestProfile={}){
 // Multi-person forms show one person card at a time: open each in turn, as a guest would.
 // The form renders after the preceding click: wait for the profile fields to exist before deciding between the multi-person and single paths
 // (counting immediately saw zero cards and zero fields, filled nothing and left the next action to fail on missing required values).
 const heightLabel=locale==='ja'?'身長（cm）':'Height (cm)';
 await scope.getByLabel(heightLabel,{exact:true}).first().waitFor({state:'attached',timeout:15000});
 const cards=scope.locator('details.guest-person-toggle');
 if(await cards.count()){for(const card of await cards.all()){for(let pass=0;pass<5;pass++){
   // Click once and wait for the card to report open (React re-renders it from activePersonIdx); press again only if it
   // never opened. A fixed 150 ms wait re-clicked a card that was still opening under load and closed it again (UX-4A flake).
   // "Open" is settled only when it is the single open card: after another card is opened the previous one stays natively
   // open until React commits the single-open state and then closes it, which hid fields mid-fill.
   const settled=(el:Element)=>(el as HTMLDetailsElement).open&&[...document.querySelectorAll('details.guest-person-toggle')].filter(d=>(d as HTMLDetailsElement).open).length===1;
   await card.page().waitForFunction(settled,await card.elementHandle(),{timeout:1500}).catch(()=>{/* not settled: open it below */});
   for(let n=0;n<3&&!await card.evaluate(settled);n++){await card.locator('summary').click();
    await card.page().waitForFunction(settled,await card.elementHandle(),{timeout:3000}).catch(()=>{/* not opened: press again */});}
   await fillOne(card,locale,values);
   if(await complete(card))break;
  }
  // After the attempts, a card that never opened or still has an empty required value is a failure, not a silent return.
  if(!await complete(card))throw new Error('GUEST_PROFILE_INCOMPLETE person '+(await card.getAttribute('data-person'))+' open='+String(await card.evaluate(e=>(e as HTMLDetailsElement).open)));
 }return;}
 await fillOne(scope,locale,values);
 if(!await complete('goto' in scope?scope.locator('body'):scope))throw new Error('GUEST_PROFILE_INCOMPLETE single-person form');
}
/** Every required number has a value and every skier-type group has a choice (checked regardless of visibility). */
const complete=(card:Locator)=>card.evaluate(e=>[...e.querySelectorAll('input[type=number][aria-required=true]')].every(i=>(i as HTMLInputElement).value!=='')&&[...e.querySelectorAll('.guest-skier-type')].every(g=>!!g.querySelector('input:checked')));
async function fillOne(scope:Page|Locator,locale:'ja'|'en',values:GuestProfile){
 const t=(j:string,e:string)=>locale==='ja'?j:e,v={heightCm:170,footCm:25.5,weightKg:60,ageAtStart:30,skierType:'TYPE_I' as const,...values};
 for(const [label,value] of [[t('身長（cm）','Height (cm)'),v.heightCm],[t('足のサイズ（cm）','Foot size (cm)'),v.footCm],[t('体重（kg）','Weight (kg)'),v.weightKg],[t('年齢','Age at start'),v.ageAtStart]] as const){
  for(const field of await scope.getByLabel(label,{exact:true}).all())if(await field.isVisible()&&await field.inputValue()==='')await field.fill(String(value));
 }
 const group=scope.getByRole('radiogroup',{name:locale==='ja'?'滑り方（ビンディング設定用）':'How you ski (for binding settings)'});
 for(const one of await group.all())if(await one.isVisible()&&!await one.getByRole('radio',{checked:true}).count())await one.getByRole('radio',{name:skierTypeName(locale,v.skierType)}).check();
}
/** R67 V1.4: choose one person's individual items (rectangular checkboxes; sport chosen first). */
export async function chooseIndividual(scope:Page|Locator,locale:'ja'|'en',items:string[]){
 const t=(j:string,e:string)=>locale==='ja'?j:e,sport=items.some(f=>f.startsWith('SNOWBOARD'))?'SNOWBOARD':'SKI',board=sport;
 await scope.getByLabel(t('用品','Equipment'),{exact:true}).selectOption('INDIVIDUAL');
 await scope.getByLabel(t('スポーツ','Sport'),{exact:true}).selectOption(sport);
 const word:Record<string,string>={SKI:'SKIS',SKI_BOOT:'BOOTS',POLE:'POLES',SNOWBOARD:'BOARD',SNOWBOARD_BOOT:'BOOTS'};
 for(const f of items)if(f!==board)await scope.getByRole('checkbox',{name:new RegExp('^'+word[f])}).check();
 if(!items.includes(board))await scope.getByRole('checkbox',{name:new RegExp('^'+word[board])}).uncheck();
}
