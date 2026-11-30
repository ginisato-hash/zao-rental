import {issuePublicationAuthority,installPublicationAuthority,revokePublicationAuthority,type PublicationApproval,type PublicationAuthority} from '../../../auth/src/publication-authority';
import {StaffOrderDrafts,type StaffOrderActor} from '../operations/staff-order-drafts';
import type {StaffPrincipal} from '../../../auth/src/staff-auth';
import {CancellationRefundWorker} from '../payment/cancellation-refund-worker';
import type {CancellationRefundGateway} from '../payment/square-refund';
import {BookingNotificationWorker} from '../notification/worker';
import {productionNotificationDelivery,type ProductionNotificationBinding} from '../notification/production-delivery';
import {exactProductionIdentityConfiguration,type ExactProductionIdentity} from '../../../auth/src/production-identity';
import {issueCommercialPriceAuthority} from '../pricing/commercial-price-authority';
import {createHash} from 'node:crypto';
import {legalCheckoutReady} from '../content/public-legal';
import type {Pool} from 'pg';
import {exact} from '../../../contracts/src/pricing';
import {canonical} from '../../../contracts/src/hold';
import {productionConfiguration,productionServices,ProductionStartupError,type ProductionConfiguration,type ProductionService,type StartupStage} from '../../../auth/src/production-config';
import {connectProductionDatabase,validateProductionCredential,verifyProductionDatabase,type ProductionDatabaseCredential} from '../../../db/src/production-connection';
import {createStaffAuth} from '../../../auth/src/staff-auth';
import type {GuestActor} from '../../../auth/src/booking-actor';
import {BookingAccess} from './booking-access';
import {BookingRecovery} from './booking-recovery';
import {composeProductionGuestSecurity} from './production-composition';
import {productionIngress,type VerifiedProductionPeer} from './production-ingress';
import {GuestBookingService} from './service';
import {HoldService} from '../inventory/hold-service';
import {QuoteService} from '../pricing/quote-service';
import {RecommendationService} from '../recommendation/recommendation-service';
import {BookingService} from '../payment/booking-service';
import {guestCatalog,guestVariants} from '../content/public-catalog';
import {PostgresAvatarVisuals} from '../../../db/src/avatar-visuals';
import {avatarGuestSecurity} from '../avatar/guest-rate';
import {loadGuestAvatar} from '../avatar/guest';
import {R2MediaProvider,type R2Credential} from '../content/r2-media';
import type {PaymentGateway} from '../../../contracts/src/rental-flow';
import {runProductionWorker,type ProductionWorkerInput} from '../../../db/src/normal-production-worker';
import {GroupOrderService} from '../group/group-service';
import {GroupCustomerService} from '../group/group-customer';
import {GroupNotificationWorker} from '../group/notification-worker';
import {invoiceDocumentsFromEnv,brandLogoLoader} from '../group/invoice-config';
import {groupRuntimeReady} from '../group/production-ready';
import {runGroupNotificationLane} from '../group/notification-lane';
export const productionConfigurationDigest=(c:ProductionConfiguration)=>createHash('sha256').update(canonical(c)).digest('hex');
export type ProductionSecretMaterial={
 database:Partial<Record<ProductionService,ProductionDatabaseCredential>>;
 guestKey:string;staffKey:string;accessKey:string;recoveryKey:string;accessKeyVersion:string;recoveryKeyVersion:string;
};
export type ProductionPaymentBinding={provider:'SQUARE';environment:'PRODUCTION';merchantId:string;applicationId?:string;credentials:()=>Promise<{environment:'PRODUCTION';merchantId:string;token:string;revoked:false}>;gateway:PaymentGateway};
export type ProductionRuntimeInput={configuration:unknown;approvedConfigurationSha256:string;
 deployment:{provider:'VERCEL';environment:'production';projectId:string;releaseId:string;origin:string};
 secrets:ProductionSecretMaterial;verifiedPeer:(request:Request)=>VerifiedProductionPeer|undefined;
 connect?:(c:ProductionConfiguration,service:ProductionService,credential:ProductionDatabaseCredential)=>Promise<Pool>;
 payment?:ProductionPaymentBinding;
 identity?:ExactProductionIdentity;
 publication?:PublicationApproval;
 refunds?:CancellationRefundGateway;
 notification?:ProductionNotificationBinding;
 media?:{environment:'PRODUCTION';permission:'OBJECT_READ';credentials:()=>Promise<R2Credential>;requestHandler?:ConstructorParameters<typeof R2MediaProvider>[5]};
 audit:(stage:StartupStage)=>Promise<void>;
};
/** One server-owned composition, using existing domain services. There is no ambient
 * URL, NODE_ENV activation, provider fetch, owner connection, or request config. */
export async function composeProductionRuntime(input:ProductionRuntimeInput){
 let stage:StartupStage='FEATURE_FLAGS';const pools:Partial<Record<ProductionService,Pool>>={};let r2:R2MediaProvider|undefined;let validatedPayment:PaymentGateway|null=null;let publication:PublicationAuthority|undefined;
 try{
  const c=productionConfiguration(input.configuration);
  if(!/^[a-f0-9]{64}$/.test(input.approvedConfigurationSha256)||productionConfigurationDigest(c)!==input.approvedConfigurationSha256||canonical(c.deployment)!==canonical(input.deployment))throw Error();
  const identityConfiguration=input.identity?exactProductionIdentityConfiguration(input.identity):null;
  if(input.identity&&(!identityConfiguration||productionConfigurationDigest(identityConfiguration)!==productionConfigurationDigest(c)))throw Error();
  const commercialIdentity=c.flags.booking&&c.flags.payment&&identityConfiguration?input.identity:undefined;
  const priceAuthority=commercialIdentity?issueCommercialPriceAuthority(commercialIdentity):undefined;
  const secrets=exact(input.secrets,['database','guestKey','staffKey','accessKey','recoveryKey','accessKeyVersion','recoveryKeyVersion']) as unknown as ProductionSecretMaterial;
  stage='GUEST_SECURITY';const roots=[secrets.guestKey,secrets.staffKey,secrets.accessKey,secrets.recoveryKey];if(roots.some(k=>typeof k!=='string'||! /^[a-f0-9]{64}$/.test(k))||new Set(roots).size!==roots.length)throw Error();
  stage='BOOKING_ACCESS';for(const v of [secrets.accessKeyVersion,secrets.recoveryKeyVersion])if(typeof v!=='string'||!/^[-A-Za-z0-9_]{1,64}$/.test(v))throw Error();
  stage='INGRESS';if(typeof input.verifiedPeer!=='function')throw Error();const ingress=productionIngress(c,input.verifiedPeer);
  stage='PAYMENT';if(c.flags.payment){const p=input.payment;if(!p||p.provider!=='SQUARE'||p.environment!=='PRODUCTION'||typeof p.credentials!=='function'||p.merchantId!==c.payment?.merchantId||p.gateway.kind!=='SQUARE_PRODUCTION'||typeof p.gateway.create!=='function'||typeof p.gateway.lookup!=='function')throw Error();const credential=exact(await p.credentials(),['environment','merchantId','token','revoked']);if(credential.environment!=='PRODUCTION'||credential.merchantId!==c.payment.merchantId||credential.revoked!==false||typeof credential.token!=='string'||credential.token.length<16)throw Error();if(commercialIdentity&&(!p.applicationId||!/^sq0idp-[-A-Za-z0-9_]{10,100}$/.test(p.applicationId)))throw Error();validatedPayment=p.gateway;}
  stage='MEDIA';if(c.flags.media){const m=input.media;if(!m||m.environment!=='PRODUCTION'||m.permission!=='OBJECT_READ')throw Error();const credentials=async()=>{const v=await m.credentials();if(!c.media||v.accountId!==c.media.accountId||v.bucket!==c.media.bucket||v.revoked||v.expiresAt.toISOString()!==c.media.credentialExpiresAt||v.expiresAt<=new Date()||!v.accessKeyId||!v.secretAccessKey)throw new ProductionStartupError('MEDIA');return v;};await credentials();r2=new R2MediaProvider(c.media!.accountId,c.media!.bucket,credentials,async()=>{throw new ProductionStartupError('MEDIA');},()=>new Date(),m.requestHandler);}
  stage='DB_CONFIG';if(!secrets.database||Object.keys(secrets.database).some(k=>!productionServices.includes(k as ProductionService)))throw Error();
  const active=new Set<ProductionService>();if(c.flags.booking)for(const s of ['auth','guest','hold','pricing','recommendation','content_read','booking_access','operations'] as const)active.add(s);
  if(c.flags.staffOperations)for(const s of ['auth','ledger','hold','transfer','pricing','recommendation','operations'] as const)active.add(s);if(c.flags.avatar)active.add('avatar_read');if(c.flags.media)active.add('content_read');
  // Validate every supplied binding before opening even the first connection.
  // The group role is validated and opened separately below: a problem with it must never take the booking/staff runtime down.
  for(const s of productionServices)if(s!=='group'&&(active.has(s)||secrets.database[s]))validateProductionCredential(c,s,secrets.database[s]);
  for(const s of active){const pool=await (input.connect??connectProductionDatabase)(c,s,secrets.database[s]!);pools[s]=pool;pool.on('error',()=>{});await verifyProductionDatabase(pool,c,s);}
  // Group application role (`<db>_group`, migration 0064): optional and isolated. Connected ONLY when its credential was supplied (the Owner's separate step), the
  // identity/least-privilege check passes and the database is really ready for it (0064 applied, the role's grants present). Anything else leaves the group APIs
  // closed (GROUP_UNCONNECTED / GROUP_NOT_CONNECTED, 503); the rest of the application never notices.
  let groupPool:Pool|null=null;
  if(secrets.database.group&&(c.flags.booking||c.flags.staffOperations)){
   try{validateProductionCredential(c,'group',secrets.database.group);const pool=await (input.connect??connectProductionDatabase)(c,'group',secrets.database.group);pool.on('error',()=>{});
    try{await verifyProductionDatabase(pool,c,'group');if(!(await groupRuntimeReady(pool)))throw Error();groupPool=pool;pools.group=pool;}catch{await pool.end().catch(()=>{});}
   }catch{/* group stays unconnected */}
  }
  const required=(s:ProductionService)=>{const p=pools[s];if(!p)throw new ProductionStartupError('DB_CONFIG');return p;};
  const base=(c.flags.booking||c.flags.staffOperations)?{
   config:{origin:c.deployment.origin,namespace:c.database.name,authSecret:secrets.guestKey,authDb:{port:5432}},
   auth:createStaffAuth(required('auth'),{origin:c.deployment.origin,secret:secrets.staffKey}),authPool:required('auth'),loginPool:required('auth'),
   holdPool:required('hold'),pricingPool:required('pricing'),recommendationPool:required('recommendation'),operationsPool:required('operations')
  }:null;
  const staff=c.flags.staffOperations?{...base!,ledgerPool:required('ledger'),transferPool:required('transfer'),groupPool}:null;
  stage='GUEST_SECURITY';const guest=c.flags.booking?await composeProductionGuestSecurity({pool:required('guest'),configuration:c.guest,approvedConfigurationSha256:c.approvedGuestSha256,serverKey:secrets.guestKey,ingress,audit:async()=>input.audit('GUEST_SECURITY')}):null;
  const service=(actor:GuestActor)=>{if(!guest)throw new ProductionStartupError('FEATURE_FLAGS');const holds=new HoldService(required('hold'),actor),quotes=new QuoteService(required('pricing'),actor,undefined,priceAuthority),recommendations=new RecommendationService(required('recommendation'),actor,holds,quotes,async variants=>guestVariants(await guestCatalog(required('content_read'),variants),variants));
   // Read existing canonical payment/booking state even with Avatar/media absent.
   // Commercial create authority remains the existing payment activation boundary.
   const bookings=new BookingService(required('operations'),required('guest'),actor,commercialIdentity?validatedPayment:null,null,commercialIdentity);return new GuestBookingService(guest.contexts,actor,recommendations,bookings,async()=>guestCatalog(required('content_read'),await holds.recommendationCatalog()),commercialIdentity?{applicationId:input.payment!.applicationId!,locations:c.payment!.locations}:undefined,legalCheckoutReady);};
  // Staff New order (consolidated order §3/§6): the same Hold/Recommendation/Quote/Booking services as the guest flow, bound to
  // the verified commercial identity, validated payment binding, price authority and legal gate. The actor is the signed-in
  // staff member; drafts live in staff_order_drafts (never a guest context). The browser cannot choose mode, identity,
  // merchant or location. Existing pools are reused; nothing is created per request beyond these service objects.
  const staffOrders=c.flags.staffOperations&&guest&&commercialIdentity?(principal:StaffPrincipal,identity:StaffOrderActor)=>{
   const holds=new HoldService(required('hold'),principal),quotes=new QuoteService(required('pricing'),principal,undefined,priceAuthority),recommendations=new RecommendationService(required('recommendation'),principal,holds,quotes,async variants=>guestVariants(await guestCatalog(required('content_read'),variants),variants));
   const bookings=new BookingService(required('operations'),required('auth'),identity,validatedPayment,null,commercialIdentity),drafts=new StaffOrderDrafts(required('operations'));
   return {drafts,service:new GuestBookingService<StaffOrderActor>(drafts,identity,recommendations,bookings,async()=>guestCatalog(required('content_read'),await holds.recommendationCatalog()),{applicationId:input.payment!.applicationId!,locations:c.payment!.locations},legalCheckoutReady)};
  }:null;
  stage='BOOKING_ACCESS';const access=guest?new BookingAccess(required('booking_access'),Buffer.from(secrets.accessKey,'hex'),secrets.accessKeyVersion):null;
  const recovery=guest&&c.flags.guestRecovery?new BookingRecovery(required('booking_access'),Buffer.from(secrets.recoveryKey,'hex'),secrets.recoveryKeyVersion,undefined,5000,true):null;
  // Customer group boundary (/api/group): same guest rate guard and server key as the booking flow. Null without a ready group pool.
  // One invoice generator for this runtime (TEST mode is impossible here): the group service freezes its settings at confirmation, the group notice worker renders and attaches the PDF.
  const invoiceDocs=invoiceDocumentsFromEnv(undefined,undefined,false);
  const group=groupPool&&guest?(()=>{const svc=new GroupOrderService(groupPool!,undefined,()=>invoiceDocs.ready(),()=>invoiceDocs.issuance(),()=>invoiceDocs.sealBytes());invoiceDocs.attach(groupPool!);return {svc,customer:new GroupCustomerService(svc,groupPool!,required('content_read')),pool:groupPool!,origin:c.deployment.origin,serverKey:secrets.guestKey,guard:(request:Request)=>guest.security.service.guard(guest.security.peer(request))};})():null;
  const refundWorker=input.refunds&&commercialIdentity?new CancellationRefundWorker(required('operations'),input.refunds,commercialIdentity):null;
  if(input.refunds&&!refundWorker)throw new ProductionStartupError('PAYMENT');
  if(input.notification&&(!commercialIdentity||!recovery))throw new ProductionStartupError('BOOKING_ACCESS');
  const notifications=input.notification?new BookingNotificationWorker(required('operations'),c.deployment.origin,recovery!,await productionNotificationDelivery(input.notification,commercialIdentity)):null;
  // Group notification delivery: the group role + the same approved Resend binding as booking notifications. Only runs when a tick is explicitly given a group limit.
  const groupNotifications=groupPool&&input.notification&&commercialIdentity?new GroupNotificationWorker(groupPool,c.deployment.origin,await productionNotificationDelivery(input.notification,commercialIdentity),5000,undefined,invoiceDocs,brandLogoLoader()):null;
  const readDerivative=async(digest:string)=>{if(!r2||! /^[a-f0-9]{64}$/.test(digest))return null;return r2.readPrivate('private/derivative/sha256/'+digest);};
  stage='MEDIA';let avatar=null;
  if(guest&&c.flags.avatar){const visuals=new PostgresAvatarVisuals(required('avatar_read')),rate=avatarGuestSecurity(required('guest'),guest.contexts,secrets.guestKey);await rate.transaction(async()=>{});
   avatar={guard:(request:Request)=>rate.guard(guest.security.peer(request)),load:(headers:Headers,scope:Parameters<typeof loadGuestAvatar>[4])=>loadGuestAvatar(guest.contexts,required('recommendation'),visuals,headers,scope),reader:()=>({findForDelivery:(id:string,hash:string,now:Date)=>visuals.findForDelivery(id,hash,now),readBytes:async(hash:string)=>{const bytes=await readDerivative(hash);return bytes?Buffer.from(bytes):null;}})};
  }
  stage='READY';await input.audit(stage);if(input.publication){if(!input.identity)throw Error();publication=issuePublicationAuthority(input.identity,input.publication);installPublicationAuthority(publication);}let closed=false;
  return Object.freeze({configuration:c,staff,guest,service,staffOrders,access,recovery,avatar,refundWorker,notifications,group,groupNotifications,readDerivative,payment:validatedPayment,contentReadPool:pools.content_read??null,
   async runWorker(workerInput:ProductionWorkerInput&{groupNotificationLimit?:number}){if(closed||!commercialIdentity)throw new ProductionStartupError('PAYMENT');
    const {groupNotificationLimit=0,...rest}=workerInput;if(!Number.isSafeInteger(groupNotificationLimit)||groupNotificationLimit<0||groupNotificationLimit>20)throw Error('NORMAL_WORKER_BATCH_REJECTED');
    const result=await runProductionWorker(commercialIdentity,rest,required('operations'),notifications,refundWorker);
    // Group notices: one bounded, leased pass in the same finite tick, only when the Owner-controlled limit is above 0 and a group pool + mail binding exist. Otherwise nothing is sent.
    if(rest.preflight)return result;
    const lane=await runGroupNotificationLane(groupNotifications,groupNotificationLimit,new Date((rest.plan as {deadline:string}).deadline));
    return lane?{...result,groupNotifications:lane}:result;},
   public:guest?{r:base!,guestPool:required('guest'),readPool:required('content_read'),contexts:guest.contexts}:null,
   // F1 (TD correction): DB must never report READY without at least one actually-open pool —
   // a dark profile with every flag false opens zero connections (`active` stays empty, `pools`
   // stays `{}`), and previously reported READY anyway just because the runtime object existed
   // and wasn't closed. 'OFF' matches the same semantics PAYMENT_ADAPTER/MEDIA already use for
   // "this capability was never turned on," not a fabricated connectivity claim.
   safeStatus:()=>({APP:closed?'UNAVAILABLE':'READY',DB:closed?'UNAVAILABLE':Object.keys(pools).length>0?'READY':'OFF',GUEST:guest?'READY':'OFF',PAYMENT_ADAPTER:commercialIdentity?'CONFIGURED_COMMERCIAL':c.flags.payment?'CONFIGURED_ACTIVATION_PENDING':'OFF',WEBHOOK:!c.flags.payment?'OFF':c.payment?.webhookNotificationUrl?'CONFIGURED_ACTIVATION_PENDING':'UNCONNECTED',MEDIA:c.flags.media?'CONFIGURED':'OFF',NOTIFICATION:notifications?'CONFIGURED':'UNCONNECTED'} as const),
   async close(){if(closed)return;closed=true;if(publication)revokePublicationAuthority(publication);r2?.close();await Promise.all(Object.values(pools).map(p=>p.end().catch(()=>{})));}
  });
 }catch(error){if(publication)revokePublicationAuthority(publication);r2?.close();await Promise.all(Object.values(pools).map(p=>p.end().catch(()=>{})));throw error instanceof ProductionStartupError?error:new ProductionStartupError(stage);}
}
export type ProductionRuntime=Awaited<ReturnType<typeof composeProductionRuntime>>;
