import {TLSSocket} from 'node:tls';
import {Pool} from 'pg';
import {squareWebhookReceiver} from '../../../packages/core/src/payment/square-webhook-receiver';
import {PgSquareProductionWebhookInbox,PgSquareWebhookInbox} from '../../../packages/db/src/square-webhook-inbox';
import {ingressConfiguration,productionIngressConfiguration,INGRESS_CLASSIFICATION,PRODUCTION_INGRESS_CLASSIFICATION,type IngressConfiguration} from './config';
import type {SquareWebhookInbox} from '../../../packages/core/src/payment/square-webhook-inbox';
function reply(status:number,classification:string,allow?:string){return Response.json({classification},{status,headers:{'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow',...(allow?{Allow:allow}:{})}});}
/** Non-secret facts of ONE real connection made with the receiver's own role: who the server says we are, which database, and whether THIS client's socket is a verified TLS connection (the client-side TLSSocket,
 *  not the backend's view alone). It reads nothing from any table and writes nothing. */
export type ReceiverDatabaseFacts={user:string;database:string;tls:true;authorized:true;checkedAt:string};
export async function probeReceiverDatabase(pool:Pick<Pool,'connect'>,now:()=>Date=()=>new Date()):Promise<ReceiverDatabaseFacts>{
 const client=await pool.connect();
 try{
  const stream=(client as unknown as {connection?:{stream?:unknown}}).connection?.stream;
  if(!(stream instanceof TLSSocket)||stream.encrypted!==true||stream.authorized!==true)throw new Error('RECEIVER_DB_TLS_NOT_PROVEN');
  const r=await client.query<{u:string;d:string}>('SELECT current_user AS u,current_database() AS d');
  const row=r.rows[0];if(!row||typeof row.u!=='string'||typeof row.d!=='string')throw new Error('RECEIVER_DB_FACTS_UNREADABLE');
  return {user:row.u,database:row.d,tls:true,authorized:true,checkedAt:now().toISOString()};
 }finally{client.release();}
}
/** One flight at a time and a short cache: the public `/health?db=1` can never become a connection amplifier. */
export function cachedFacts<T>(fn:()=>Promise<T>,ttlMs:number,now:()=>number=()=>Date.now()):()=>Promise<T>{
 let value:{at:number;v:T}|null=null,flight:Promise<T>|null=null;
 return async()=>{
  if(value&&now()-value.at<ttlMs)return value.v;
  if(!flight)flight=fn().then(v=>{value={at:now(),v};return v;}).finally(()=>{flight=null;});
  return flight;
 };
}
/** Exported factory permits fixture verification without opening a DB or changing process env. `databaseFacts` is the optional real-connection probe (Production only; absent in fixtures that open no DB). */
export function ingressHandler(config:IngressConfiguration|null,inbox:()=>SquareWebhookInbox,databaseFacts?:()=>Promise<ReceiverDatabaseFacts>){
 const receive=squareWebhookReceiver(config?.webhook??null,inbox);
 return async(request:Request):Promise<Response>=>{
  const url=new URL(request.url);
  if(url.pathname==='/health'&&request.method==='GET'&&url.searchParams.get('db')==='1'){
   // Real, non-destructive connection proof for release acceptance: Production class only, answers which deployment (platform-injected id) made which role/database/TLS connection. No table is read, nothing is written.
   if(config?.webhook.environment!=='PRODUCTION'||!databaseFacts)return reply(503,'DB_PROBE_UNAVAILABLE');
   try{return Response.json({classification:PRODUCTION_INGRESS_CLASSIFICATION,deploymentId:process.env.VERCEL_DEPLOYMENT_ID??null,db:await databaseFacts()},{status:200,headers:{'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'}});}
   catch{return reply(503,'RECEIVER_DB_UNREACHABLE');}
  }
  if(url.pathname==='/health')return request.method==='GET'?reply(200,config?.webhook.environment==='PRODUCTION'?PRODUCTION_INGRESS_CLASSIFICATION:INGRESS_CLASSIFICATION):reply(405,'METHOD_NOT_ALLOWED','GET');
  if(url.pathname!=='/api/webhooks/square')return reply(404,'NOT_FOUND');
  if(url.search)return reply(400,'QUERY_NOT_ALLOWED');
  return receive(request);
 };
}
/** Environment decides the inbox adapter: Production uses only the receive_production() wrapper. */
export function ingressInbox(config:IngressConfiguration,pool:Pool):SquareWebhookInbox{return config.webhook.environment==='PRODUCTION'?new PgSquareProductionWebhookInbox(pool):new PgSquareWebhookInbox(pool);}
// No top-level DB connection, background worker, provider client or log sink.
const config=productionIngressConfiguration(process.env)??ingressConfiguration(process.env);let pool:Pool|undefined;
const sharedPool=()=>{
 if(!config)throw new Error('INGRESS_NOT_CONFIGURED');
 if(!pool){pool=new Pool(config.database);pool.on('error',()=>{/* Never log driver details or credentials. */});}
 return pool;
};
export const handle=ingressHandler(config,()=>ingressInbox(config!,sharedPool()),cachedFacts(()=>probeReceiverDatabase(sharedPool()),15_000));
