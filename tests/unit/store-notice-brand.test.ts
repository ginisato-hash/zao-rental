import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync,statSync} from 'node:fs';
import {join,extname} from 'node:path';
import {renderToStaticMarkup} from 'react-dom/server';
import {createElement} from 'react';
import {StoreNotice} from '../../apps/web/src/components/StoreNotice';

const html=(ja:boolean)=>renderToStaticMarkup(createElement(StoreNotice,{ja}));

test('store notice renders the exact Japanese strings',()=>{
 const h=html(true);
 assert.match(h,/駐車場について/);
 assert.ok(h.includes('両ステーションとも、レンタル用品の受け取り・返却時の一時駐車は可能ですが、専用駐車場はございません。'));
 assert.match(h,/Mountain Station<\/strong> HOTEL JURINにご宿泊のお客様におすすめです。/);
 assert.match(h,/Central Station<\/strong> その他のお客様におすすめです。/);
 assert.ok(!h.includes('その他の宿泊施設'));
});

test('store notice renders the exact English strings',()=>{
 const h=html(false);
 assert.match(h,/>Parking</);
 assert.ok(h.includes('At both stations, temporary parking for picking up and returning rental gear is possible, but there is no dedicated parking lot.'));
 assert.match(h,/Mountain Station<\/strong> Recommended for guests staying at HOTEL JURIN\./);
 assert.match(h,/Central Station<\/strong> Recommended for all other guests\./);
});

test('GuestBooking mounts the store notice on the date/store step',()=>{
 const src=readFileSync('apps/web/src/components/GuestBooking.tsx','utf8');
 assert.match(src,/<StoreNotice ja=\{ja\}\/>/);
});

const ROOTS=['apps/web/src','apps/web/public','packages'];
const EXT=new Set(['.ts','.tsx','.css','.json','.md','.txt','.svg','.html','.mjs']);
function walk(d:string,out:string[]=[]):string[]{
 for(const n of readdirSync(d)){
  if(n==='node_modules'||n==='.next')continue;
  const p=join(d,n),s=statSync(p);
  if(s.isDirectory())walk(p,out);else if(EXT.has(extname(p)))out.push(p);
 }
 return out;
}

test('wrong brand notation SALOMON STATION never appears in public sources',()=>{
 // Allow-list: none. Internal ids/URLs (salomonstation-zao.com) contain no space and do not match.
 const wrong=/(?<!RENTAL\s)SALOMON[  ]+STATION|サロモン[ 　]*ステーション/i;
 const hits:string[]=[];
 for(const r of ROOTS)for(const f of walk(r)){
  readFileSync(f,'utf8').split('\n').forEach((l,i)=>{if(wrong.test(l))hits.push(`${f}:${i+1}`);});
 }
 assert.deepEqual(hits,[]);
});
