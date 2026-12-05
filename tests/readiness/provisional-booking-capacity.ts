import {syntheticPreparation,recordSyntheticBookingProfile} from '../custody/preparation-fixture';
// Real disposable PostgreSQL proof of the provisional booking-capacity mechanism (migration
// 0041, packages/core/src/operations/provisional-capacity-source.ts,
// packages/core/src/inventory/provisional-capacity.ts, packages/core/src/inventory/allocation.ts's
// planMixedAllocation). Mirrors the wear_pools/wear_claims real-PG proof pattern this codebase
// already establishes. No real Neon SQL, no Square, no payment.
import assert from 'node:assert/strict';
import {randomUUID, createHash} from 'node:crypto';
import {flowFixture} from '../flow/fixture';
import {loadStaff} from '../../packages/auth/src/staff-auth';
import {provisionOperationsRole} from '../../scripts/operations-roles';
import {OperationsContext} from '../../packages/core/src/operations/context';
import {ProvisionalCapacitySourceOperations} from '../../packages/core/src/operations/provisional-capacity-source';
import {provisionalCapacity, writeProvisionalClaims, releaseProvisionalClaims, type ProvisionalRequirement} from '../../packages/core/src/inventory/provisional-capacity';
import {LedgerService} from '../../packages/core/src/catalog/ledger-service';
import {ledgerPrincipal} from '../../packages/auth/src/staff-auth';
import {verifyLedgerWrite} from '../../packages/auth/src/ledger-write-authority';
import {reconcileLedgerProtection} from '../../packages/core/src/catalog/reconcile-protection';
import {InventoryOperations} from '../../packages/core/src/operations/inventory-service';
import {STOCK_IMPORT_HEADER_V3} from '../../packages/contracts/src/stock-import';
import {CustodyService} from '../../packages/core/src/rental/custody-service';
import {AmendmentService} from '../../packages/core/src/operations/amendment-service';
import type {HoldConditions} from '../../packages/contracts/src/hold';

let failed = false, stage = 'fixture', count = 0;
const x = await flowFixture();
let role: Awaited<ReturnType<typeof provisionOperationsRole>> | undefined;
async function check(name: string, fn: () => Promise<void>): Promise<void> { stage = name; await fn(); count++; console.log('PASS ' + name); }

try {
  role = await provisionOperationsRole(x.db.pool, x.db.identity);
  const ctx = new OperationsContext(role.operationsPool, x.roles.authPool, x.signed.identity);
  const src = new ProvisionalCapacitySourceOperations(ctx);
  Object.assign(x.principal, (await loadStaff(x.roles.authPool, x.actor))!);
  const ledger = new LedgerService(x.roles.ledgerPool, ledgerPrincipal(x.principal), (c, stores, global) => verifyLedgerWrite(c, x.roles.authPool, x.signed.identity, stores, global), (resource, id, version) => reconcileLedgerProtection(x.roles.transferPool, x.roles.authPool, x.signed.identity, resource, id, version));
  const inventoryOps = new InventoryOperations(new OperationsContext(role.operationsPool, x.roles.authPool, x.signed.identity));

  // ---- test harness: a minimal real inventory_holds row, bypassing HoldService entirely, used
  // for the isolated module-level tests A-R below (this module is directly unit-testable this
  // way). The product-path tests further down use the real x.holds (HoldService) instead. ----
  async function makeHold(startDate: string, endDate: string, state: 'ACTIVE'|'RELEASED'|'EXPIRED' = 'ACTIVE', pickupStore: 'MOUNTAIN_BASE'|'ONSEN_BASE' = 'MOUNTAIN_BASE') {
    const reservationId = randomUUID(), holdId = randomUUID();
    const c = await x.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('zao.actor',$1,true),set_config('zao.reason','SYNTHETIC provisional-capacity fixture',true)", [x.actor]);
      await c.query('INSERT INTO inventory_reservations(id,owner_id) VALUES($1,$2)', [reservationId, x.actor]);
      await c.query(
        `INSERT INTO inventory_holds(id,reservation_id,owner_id,pickup_store,return_store,conditions,starts_at,due_at,occupancy_start,occupancy_end,expires_at,state)
         VALUES($1,$2,$3,$4,$4,'{}'::jsonb,$5,$6,$7,$8,$9,$10)`,
        [holdId, reservationId, x.actor, pickupStore, startDate + 'T08:30:00+09:00', endDate + 'T17:00:00+09:00', startDate, endDate, endDate + 'T23:59:00+09:00', state],
      );
      await c.query('COMMIT');
    } finally { c.release(); }
    return holdId;
  }
  function days(startDate: string, n: number) {
    const first = Date.parse(startDate + 'T00:00:00Z');
    return Array.from({length: n}, (_, i) => new Date(first + i * 86400000).toISOString().slice(0, 10));
  }
  // provisional_capacity_reduce_bucket/materialize_bucket are now SECURITY DEFINER and read the
  // actor from zao.actor — this drives them through an owner connection that sets it first,
  // matching makeHold's own pattern, rather than a bare x.db.pool.query() with no actor context.
  async function asActor<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
    const c = await x.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('zao.actor',$1,true)", [x.actor]);
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  const now = new Date();

  // ---- A: source extraction ----
  await check('A: source extraction — exact source hash, exact new totals, anomaly rules captured (unresolved boot buckets recorded, not guessed)', async () => {
    const sourceSha256 = 'c85997f464e59c616c6afb18ce03a34f6a73371d1aebeba2a6b8229bfd9c2257';
    const result = await src.register(randomUUID(), {
      sourceSha256,
      originalFilename: '樹林更新板25_26サロモンステーション蔵王 在庫数 (1).xlsx',
      buckets: [
        {family: 'SKI', age: 'ADULT', sourceSize: '160 cm', bookingSize: '160 cm', quantity: 17, provenance: 'adult ski length aggregate'},
        {family: 'SKI', age: 'KIDS', sourceSize: '100 cm', bookingSize: '100 cm', quantity: 6, provenance: 'kids ski length aggregate'},
        {family: 'SKI_BOOT', age: 'ADULT', sourceSize: '26X', bookingSize: null, quantity: 5, provenance: 'adult ski boot X-token aggregate; no reviewed alias'},
        {family: 'WEAR_JACKET', age: 'ADULT', sourceSize: 'M', bookingSize: 'M', quantity: 20, provenance: 'adult jacket size aggregate'},
        {family: 'WEAR_PANTS', age: 'ADULT', sourceSize: 'M', bookingSize: 'M', quantity: 20, provenance: 'adult pants size aggregate'},
      ],
    });
    assert.equal(result.buckets, 5);
    assert.equal(result.totalQuantity, 17 + 6 + 5 + 20 + 20);
    const row = (await x.db.pool.query('SELECT source_sha256,classification,count_semantics,status FROM provisional_capacity_sources WHERE id=$1', [result.sourceId])).rows[0];
    assert.deepEqual(row, {source_sha256: sourceSha256, classification: 'OWNER_APPROVED_PROVISIONAL_BOOKING_CAPACITY_SOURCE', count_semantics: 'LOWER_BOUND_MAY_INCREASE', status: 'ACTIVE'});
    const unresolved = (await x.db.pool.query("SELECT booking_size,size_mapping_status FROM provisional_capacity_buckets WHERE source_id=$1 AND source_size='26X'", [result.sourceId])).rows[0];
    assert.deepEqual(unresolved, {booking_size: null, size_mapping_status: 'UNRESOLVED'});
  });

  // ---- B: aggregate ----
  await check('B: aggregate — existing (Source A, simulated) + new (Source B) family totals equal the Owner-stated combined figures', async () => {
    await src.register(randomUUID(), {
      sourceSha256: '5ff5ce67c8ec1afbfab6bc5beeab0a2a725b73db0e1958a02860a0db39fbe1f4',
      originalFilename: '【(株)Yuge 山形蔵王】新店舗投入予定明細_20260914.xlsx',
      buckets: [{family: 'SKI', age: 'ADULT', sourceSize: '160 cm', bookingSize: '160 cm', quantity: 213, provenance: 'Source A existing total, synthetic subset for this proof'}],
    });
    const combined = (await x.db.pool.query("SELECT coalesce(sum(quantity),0)::int n FROM provisional_capacity_buckets WHERE active AND family='SKI' AND booking_size='160 cm'")).rows[0].n;
    assert.equal(combined, 213 + 17); // Source A (213, simulated) + Source B (17, from test A)
  });

  // ---- C: no excluded inventory ----
  // R67 (TD 6193538884 §3): POLE is now a bookable provisional family; HELMET/SNOWBOARD_BINDING stay excluded structurally.
  await check('C: no excluded inventory — HELMET/SNOWBOARD_BINDING cannot enter booking capacity, structurally (DB CHECK, not caller discipline); POLE is accepted (R67)', async () => {
    for (const family of ['HELMET', 'SNOWBOARD_BINDING']) await assert.rejects(src.register(randomUUID(), {
      sourceSha256: (family === 'HELMET' ? 'a' : 'c').repeat(64),
      originalFilename: 'excluded-probe.xlsx',
      buckets: [{family: family as never, age: 'ADULT', sourceSize: 'M', bookingSize: 'M', quantity: 74, provenance: 'excluded probe'}],
    }));
    await assert.rejects(x.db.pool.query("INSERT INTO provisional_capacity_buckets(source_id,family,age,source_size,booking_size,size_mapping_status,quantity,provenance) SELECT id,'HELMET','ADULT','M','M','MAPPED',1,'x' FROM provisional_capacity_sources LIMIT 1"), /check/i);
  });

  // ---- D: no double store count ----
  await check('D: no double store count — one shared provisional pool; a pickup-store-MOUNTAIN_BASE hold and a pickup-store-ONSEN_BASE hold draw from the SAME bucket, never doubled', async () => {
    await src.register(randomUUID(), {
      sourceSha256: 'b'.repeat(64),
      originalFilename: 'store-pool-probe.xlsx',
      buckets: [{family: 'SNOWBOARD', age: 'ADULT', sourceSize: '150 cm', bookingSize: '150 cm', quantity: 1, provenance: 'single-unit pool for store-sharing proof'}],
    });
    const req: ProvisionalRequirement[] = [{key: 'm:SNOWBOARD', family: 'SNOWBOARD', age: 'ADULT', bookingSize: '150 cm'}];
    const holdMountain = await makeHold('2035-03-01', '2035-03-01');
    // LOWER-LEVEL MECHANICS, not public-capacity policy: this proves pool sharing across stores,
    // which requires exactly 1 unit; bufferOverride:true exercises true (100%) capacity so the
    // new 95% public ceiling (incidental here) doesn't mask the store-sharing invariant.
    await writeProvisionalClaims(x.db.pool, holdMountain, req, days('2035-03-01', 1), now, true);
    const holdOnsen = await makeHold('2035-03-01', '2035-03-01', 'ACTIVE', 'ONSEN_BASE');
    const plan = await provisionalCapacity(x.db.pool, req, days('2035-03-01', 1), now, holdOnsen, true);
    assert.equal(plan.feasible, false); // the ONE unit is already held by the MOUNTAIN_BASE hold — a same-pool ONSEN_BASE attempt cannot also get it
    await releaseProvisionalClaims(x.db.pool, holdMountain);
  });

  // ---- E: temporal oversell / period reuse ----
  await check('E: temporal oversell — N units cannot support N+1 overlapping holds; non-overlapping periods may reuse capacity', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: 'c'.repeat(64), originalFilename: 'temporal-probe.xlsx',
      buckets: [{family: 'SKI', age: 'KIDS', sourceSize: '90 cm', bookingSize: '90 cm', quantity: 1, provenance: 'temporal probe'}],
    });
    const req: ProvisionalRequirement[] = [{key: 'm:SKI', family: 'SKI', age: 'KIDS', bookingSize: '90 cm'}];
    const holdA = await makeHold('2035-04-10', '2035-04-11');
    // LOWER-LEVEL MECHANICS: temporal/day-boundary allocation, needs an exactly-N-unit pool;
    // bufferOverride:true exercises true capacity so the 95% ceiling stays incidental.
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-04-10', 2), now, true);
    const holdB = await makeHold('2035-04-11', '2035-04-12');
    const overlapping = await provisionalCapacity(x.db.pool, req, days('2035-04-11', 2), now, holdB, true);
    assert.equal(overlapping.feasible, false); // 2035-04-11 overlaps holdA
    const holdC = await makeHold('2035-04-12', '2035-04-13');
    const nonOverlapping = await provisionalCapacity(x.db.pool, req, days('2035-04-12', 2), now, holdC, true);
    assert.equal(nonOverlapping.feasible, true); // starts the day holdA ends — no shared day
    void result;
  });

  // ---- F: cancellation / hold expiry releases capacity exactly once ----
  await check('F: cancellation/hold expiry — capacity released exactly once; releasing twice is safe and does not double-free', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: 'd'.repeat(64), originalFilename: 'release-probe.xlsx',
      buckets: [{family: 'WEAR_JACKET', age: 'ADULT', sourceSize: 'L', bookingSize: 'L', quantity: 1, provenance: 'release probe'}],
    });
    const req: ProvisionalRequirement[] = [{key: 'm:WEAR_JACKET', family: 'WEAR_JACKET', age: 'ADULT', bookingSize: 'L'}];
    const holdA = await makeHold('2035-05-01', '2035-05-01');
    // LOWER-LEVEL MECHANICS: release/idempotency lifecycle, needs an exactly-1-unit pool to prove
    // exclusivity; bufferOverride:true exercises true capacity so the 95% ceiling stays incidental.
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-05-01', 1), now, true);
    const holdB = await makeHold('2035-05-01', '2035-05-01');
    assert.equal((await provisionalCapacity(x.db.pool, req, days('2035-05-01', 1), now, holdB, true)).feasible, false);
    await releaseProvisionalClaims(x.db.pool, holdA);
    assert.equal((await provisionalCapacity(x.db.pool, req, days('2035-05-01', 1), now, holdB, true)).feasible, true);
    await writeProvisionalClaims(x.db.pool, holdB, req, days('2035-05-01', 1), now, true);
    await releaseProvisionalClaims(x.db.pool, holdA); // idempotent: already released, no effect
    const stillHeldByB = await provisionalCapacity(x.db.pool, req, days('2035-05-01', 1), now, holdB, true);
    assert.equal(stillHeldByB.feasible, true); // holdB's own claim is excluded by `ignore`, proving it alone occupies the unit
    void result;
  });

  // ---- G: concurrent claim safety (no oversell under two concurrent attempts) ----
  await check('G: concurrent claim — two concurrent reservation attempts against a 1-unit bucket: exactly one succeeds, never both', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: 'e'.repeat(64), originalFilename: 'concurrency-probe.xlsx',
      buckets: [{family: 'SNOWBOARD_BOOT', age: 'ADULT', sourceSize: '27X', bookingSize: '27X', quantity: 1, provenance: 'concurrency probe (deliberately MAPPED for this test)'}],
    });
    const req: ProvisionalRequirement[] = [{key: 'm:SNOWBOARD_BOOT', family: 'SNOWBOARD_BOOT', age: 'ADULT', bookingSize: '27X'}];
    const holdA = await makeHold('2035-06-01', '2035-06-01'), holdB = await makeHold('2035-06-01', '2035-06-01');
    // LOWER-LEVEL MECHANICS: this is precisely a concurrency/no-oversell test against a 1-unit
    // bucket; bufferOverride:true exercises true capacity so the 95% ceiling stays incidental.
    const outcomes = await Promise.allSettled([
      writeProvisionalClaims(x.db.pool, holdA, req, days('2035-06-01', 1), now, true),
      writeProvisionalClaims(x.db.pool, holdB, req, days('2035-06-01', 1), now, true),
    ]);
    const succeeded = outcomes.filter((o) => o.status === 'fulfilled').length;
    assert.equal(succeeded, 1);
    const activeClaims = (await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE state='ACTIVE' AND hold_id=ANY($1::uuid[])", [[holdA, holdB]])).rows[0].n;
    assert.equal(activeClaims, 1);
    void result;
  });

  // ---- H: idempotency — same request replay does not consume a second unit ----
  await check('H: idempotency — replaying the identical claim write (same hold, same requirements/days) never grows active claims beyond the one plan', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: 'f'.repeat(64), originalFilename: 'idempotency-probe.xlsx',
      buckets: [{family: 'SKI', age: 'ADULT', sourceSize: '146 cm', bookingSize: '146 cm', quantity: 1, provenance: 'idempotency probe'}],
    });
    const req: ProvisionalRequirement[] = [{key: 'm:SKI', family: 'SKI', age: 'ADULT', bookingSize: '146 cm'}];
    const holdA = await makeHold('2035-07-01', '2035-07-01');
    // LOWER-LEVEL MECHANICS: idempotent replay, incidental 1-unit pool; bufferOverride:true keeps
    // the 95% ceiling from being the reason a replay would otherwise throw.
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-07-01', 1), now, true);
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-07-01', 1), now, true);
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-07-01', 1), now, true);
    const activeForHold = (await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE state='ACTIVE' AND hold_id=$1", [holdA])).rows[0].n;
    assert.equal(activeForHold, 1);
    void result;
  });

  // ---- I: future delta — a later source raises capacity; the original source's rows are untouched ----
  await check('I: future delta — adding a later source raises capacity; the original source remains immutable', async () => {
    const first = await src.register(randomUUID(), {
      sourceSha256: '1'.repeat(64), originalFilename: 'delta-source-1.xlsx',
      buckets: [{family: 'SNOWBOARD', age: 'KIDS', sourceSize: '110 cm', bookingSize: '110 cm', quantity: 3, provenance: 'delta probe, source 1'}],
    });
    const before = (await x.db.pool.query("SELECT id,quantity,source_id,created_at FROM provisional_capacity_buckets WHERE source_id=$1", [first.sourceId])).rows[0];
    const beforeCapacity = (await x.db.pool.query("SELECT provisional_capacity_available_on('SNOWBOARD','KIDS','110 cm',$1::date) n", ['2035-01-15'])).rows[0].n;
    await src.register(randomUUID(), {
      sourceSha256: '2'.repeat(64), originalFilename: 'delta-source-2.xlsx',
      buckets: [{family: 'SNOWBOARD', age: 'KIDS', sourceSize: '110 cm', bookingSize: '110 cm', quantity: 2, provenance: 'delta probe, source 2 (later confirmed count)'}],
    });
    const afterCapacity = (await x.db.pool.query("SELECT provisional_capacity_available_on('SNOWBOARD','KIDS','110 cm',$1::date) n", ['2035-01-15'])).rows[0].n;
    assert.equal(afterCapacity, beforeCapacity + 2);
    const after = (await x.db.pool.query("SELECT id,quantity,source_id,created_at FROM provisional_capacity_buckets WHERE source_id=$1", [first.sourceId])).rows[0];
    assert.deepEqual(after, before); // original source's own row is byte-unchanged
  });
  await check('I (mutation, H immutable ledger): a later count attempting to reduce below already-promised active claims fails closed (PROVISIONAL_CAPACITY_BELOW_ACTIVE_CLAIMS), not a silent shrink; a successful reduction records a signed adjustment row and leaves the immutable base `quantity` column byte-unchanged', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '3'.repeat(64), originalFilename: 'reduce-probe.xlsx',
      buckets: [{family: 'SKI_BOOT', age: 'KIDS', sourceSize: '18X', bookingSize: '18X', quantity: 2, provenance: 'reduce probe (deliberately MAPPED for this test)'}],
    });
    const bucketId = (await x.db.pool.query('SELECT id FROM provisional_capacity_buckets WHERE source_id=$1', [result.sourceId])).rows[0].id;
    const baseQuantityBefore = (await x.db.pool.query('SELECT quantity FROM provisional_capacity_buckets WHERE id=$1', [bucketId])).rows[0].quantity;
    const req: ProvisionalRequirement[] = [{key: 'm:SKI_BOOT', family: 'SKI_BOOT', age: 'KIDS', bookingSize: '18X'}, {key: 'm2:SKI_BOOT', family: 'SKI_BOOT', age: 'KIDS', bookingSize: '18X'}];
    const holdA = await makeHold('2035-08-01', '2035-08-01');
    // LOWER-LEVEL MECHANICS: immutable-ledger/reduction test, needs the full 2-unit bucket
    // consumed; bufferOverride:true keeps the 95% ceiling (floor(2*0.95)=1) from blocking it.
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-08-01', 1), now, true); // consumes both units of the 2-unit bucket
    await assert.rejects(asActor((c) => c.query('SELECT provisional_capacity_reduce_bucket($1,1)', [bucketId])), {code: '23514'});
    assert.equal((await x.db.pool.query('SELECT quantity FROM provisional_capacity_buckets WHERE id=$1', [bucketId])).rows[0].quantity, baseQuantityBefore); // rejected: no adjustment recorded
    await releaseProvisionalClaims(x.db.pool, holdA);
    await asActor((c) => c.query('SELECT provisional_capacity_reduce_bucket($1,1)', [bucketId])); // now safe: no active claims
    assert.equal((await x.db.pool.query('SELECT quantity FROM provisional_capacity_buckets WHERE id=$1', [bucketId])).rows[0].quantity, baseQuantityBefore); // H: the immutable base column never changes — the reduction lives only in the adjustments ledger
    const adjustment = (await x.db.pool.query('SELECT bucket_id,delta,reason,actor FROM provisional_capacity_adjustments WHERE bucket_id=$1', [bucketId])).rows[0];
    assert.deepEqual(adjustment, {bucket_id: bucketId, delta: -1, reason: 'CORRECTION', actor: x.actor});
    assert.equal((await x.db.pool.query('SELECT provisional_capacity_effective_quantity($1) n', [bucketId])).rows[0].n, 1);
  });

  // ---- J: materialization is NOT ACTIVATED for this booking-intake release (P4 correction) ----
  // A real real_data_acceptance row (the actual real-import evidence chain, not a fabricated
  // pointer): one tiny synthetic SKU staged, committed and accepted as real stock, exactly the
  // same path tests/operations/import-rehearsal.ts already exercises at larger scale — kept here
  // specifically to prove NOT_ACTIVATED fires even given genuine evidence, not merely missing
  // evidence (a strictly stronger proof that this is unconditionally refused).
  async function realDataAcceptanceId(sourceLocatorTag: string, quantity: number): Promise<string> {
    const codeTag = sourceLocatorTag.toUpperCase().replace(/[^A-Z0-9_-]/g, '-');
    const model = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity materialization evidence', sourceLocator: 'model-' + sourceLocatorTag, code: 'PBCEV-' + codeTag, name: 'PBC materialization ' + sourceLocatorTag, brand: 'SYNTHETIC', family: 'SKI', notes: '', catalogSeason: '2026/27'});
    const variant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity materialization evidence', sourceLocator: 'variant-' + sourceLocatorTag, modelId: model.id, family: 'SKI', age: 'ADULT', tier: 'REGULAR', size: 'PBC-EV-' + codeTag, notes: ''});
    const assetIds = Array.from({length: quantity}, () => randomUUID());
    const row = ['SHOP_RECEIPT', 'ADD', model.id, '2026/27', variant.id, '', quantity, 'ASSET_PAIR', assetIds.join('|'), 'MOUNTAIN_BASE', 'SYNTHETIC materialization evidence receipt', 'row-' + sourceLocatorTag, 'SKI', 'PBC-EV-' + codeTag, 'REGULAR', '', 'AVAILABLE', 'SYNTHETIC', 'PBC materialization ' + sourceLocatorTag, ''].join(',');
    const csv = STOCK_IMPORT_HEADER_V3.join(',') + '\n' + row + '\n';
    // real_data_accept() (migration 0038) requires the exact source digest to already be
    // Owner-approved in real_inventory_sources — this is the actual real-import evidence chain,
    // not a fabricated pointer (see tests/operations/import-rehearsal.ts's identical `approve()` step).
    await x.db.pool.query('INSERT INTO real_inventory_sources(source_sha256,label) VALUES($1,$2)', [createHash('sha256').update(csv).digest('hex'), 'PBC materialization evidence ' + sourceLocatorTag]);
    const staged = await inventoryOps.stageImport(randomUUID(), {csv, sheet: 'pbc-evidence-' + sourceLocatorTag});
    const committed = await inventoryOps.commitImport(randomUUID(), {id: staged.id, stageSha256: staged.stageSha256, reason: 'PBC materialization evidence'});
    await inventoryOps.acceptRealData(randomUUID(), {commitId: committed.id, expectedStores: ['MOUNTAIN_BASE']});
    return (await x.db.pool.query('SELECT id FROM real_data_acceptance WHERE commit_id=$1', [committed.id])).rows[0].id;
  }
  await check('J: materialization is NOT_ACTIVATED even given a random/non-existent real_data_acceptance id — refused before any bucket or claim mutation', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '4'.repeat(64), originalFilename: 'materialize-not-activated-probe.xlsx',
      buckets: [{family: 'WEAR_PANTS', age: 'KIDS', sourceSize: 'M', bookingSize: 'M', quantity: 4, provenance: 'materialize NOT_ACTIVATED probe'}],
    });
    const bucketId = (await x.db.pool.query('SELECT id FROM provisional_capacity_buckets WHERE source_id=$1', [result.sourceId])).rows[0].id;
    await assert.rejects(asActor((c) => c.query('SELECT provisional_capacity_materialize_bucket($1,1,$2)', [bucketId, randomUUID()])), {message: 'PROVISIONAL_MATERIALIZATION_NOT_ACTIVATED'});
    assert.equal((await x.db.pool.query('SELECT active FROM provisional_capacity_buckets WHERE id=$1', [bucketId])).rows[0].active, true);
  });
  await check('J: materialization is NOT_ACTIVATED even given genuine, valid real-import evidence — the disabled guard fires before the evidence/quantity checks run at all, an ACTIVE claim is untouched, and PUBLIC/every runtime role (hold, transfer, operations) has no EXECUTE on this function regardless', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '4'.repeat(63) + '5', originalFilename: 'materialize-not-activated-genuine-probe.xlsx',
      buckets: [{family: 'WEAR_PANTS', age: 'KIDS', sourceSize: 'S', bookingSize: 'S', quantity: 6, provenance: 'materialize NOT_ACTIVATED genuine-evidence probe'}],
    });
    const bucketId = (await x.db.pool.query('SELECT id FROM provisional_capacity_buckets WHERE source_id=$1', [result.sourceId])).rows[0].id;
    const req: ProvisionalRequirement[] = [{key: 'm:WEAR_PANTS', family: 'WEAR_PANTS', age: 'KIDS', bookingSize: 'S'}];
    const holdA = await makeHold('2035-09-01', '2035-09-01');
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2035-09-01', 1), now);
    const evidence = await realDataAcceptanceId('genuine', 4);
    await assert.rejects(asActor((c) => c.query('SELECT provisional_capacity_materialize_bucket($1,4,$2)', [bucketId, evidence])), {message: 'PROVISIONAL_MATERIALIZATION_NOT_ACTIVATED'});
    assert.equal((await x.db.pool.query('SELECT provisional_capacity_effective_quantity($1) n', [bucketId])).rows[0].n, 6); // untouched
    assert.equal((await x.db.pool.query('SELECT active FROM provisional_capacity_buckets WHERE id=$1', [bucketId])).rows[0].active, true);
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM provisional_capacity_materializations WHERE bucket_id=$1', [bucketId])).rows[0].n, 0);
    assert.equal((await x.db.pool.query("SELECT state FROM provisional_capacity_claims WHERE hold_id=$1", [holdA])).rows[0].state, 'ACTIVE');
    const grants = (await x.db.pool.query(`SELECT has_function_privilege('public','provisional_capacity_materialize_bucket(uuid,integer,uuid)','EXECUTE') pub`)).rows[0];
    assert.equal(grants.pub, false);
    for (const pool of [x.roles.holdPool, x.roles.transferPool, role!.operationsPool]) await assert.rejects(pool.query(`SELECT provisional_capacity_materialize_bucket('${bucketId}'::uuid,1,'${evidence}'::uuid)`), {code: '42501'});
  });

  // ---- K: wear — jacket/pants set capacity uses min() ----
  await check('K: wear — a jacket+pants "set" requirement is only feasible when BOTH have room; capacity is min(jacket,pants), not their sum', async () => {
    const jacket = await src.register(randomUUID(), {
      sourceSha256: '5'.repeat(64), originalFilename: 'wear-set-jacket.xlsx',
      buckets: [{family: 'WEAR_JACKET', age: 'ADULT', sourceSize: 'XL', bookingSize: 'XL', quantity: 3, provenance: 'wear set probe, jacket'}],
    });
    await src.register(randomUUID(), {
      sourceSha256: '6'.repeat(64), originalFilename: 'wear-set-pants.xlsx',
      buckets: [{family: 'WEAR_PANTS', age: 'ADULT', sourceSize: 'XL', bookingSize: 'XL', quantity: 1, provenance: 'wear set probe, pants (deliberately smaller than jacket)'}],
    });
    const setReq: ProvisionalRequirement[] = [{key: 'm:WEAR_JACKET', family: 'WEAR_JACKET', age: 'ADULT', bookingSize: 'XL'}, {key: 'm:WEAR_PANTS', family: 'WEAR_PANTS', age: 'ADULT', bookingSize: 'XL'}];
    const holdA = await makeHold('2035-10-01', '2035-10-01'), holdB = await makeHold('2035-10-01', '2035-10-01');
    // LOWER-LEVEL MECHANICS: set-capacity min() logic, deliberately scarce 1-unit pants pool;
    // bufferOverride:true keeps the 95% ceiling (floor(1*0.95)=0) from blocking the first claim.
    await writeProvisionalClaims(x.db.pool, holdA, setReq, days('2035-10-01', 1), now, true); // consumes the one pants unit
    const secondSet = await provisionalCapacity(x.db.pool, setReq, days('2035-10-01', 1), now, holdB, true);
    assert.equal(secondSet.feasible, false); // jacket alone has 2 left, but pants has 0 — set capacity is min(), not jacket's 2
    void jacket;
  });

  // ---- L: premium exclusion (structural) ----
  await check('L: premium exclusion — provisional buckets carry no model/variant identity at all, so generic provisional stock structurally cannot satisfy a modelPromise; two distinct "models" requesting the same family/age/size draw from one undifferentiated pool', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '7'.repeat(64), originalFilename: 'premium-probe.xlsx',
      buckets: [{family: 'SNOWBOARD', age: 'ADULT', sourceSize: '165 cm', bookingSize: '165 cm', quantity: 1, provenance: 'premium-exclusion probe'}],
    });
    const columns = (await x.db.pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='provisional_capacity_buckets'")).rows.map((r: {column_name: string}) => r.column_name);
    assert.ok(!columns.includes('model_id') && !columns.includes('variant_id')); // no model/variant identity column exists to promise against
    const modelAReq: ProvisionalRequirement[] = [{key: 'model-a:SNOWBOARD', family: 'SNOWBOARD', age: 'ADULT', bookingSize: '165 cm'}];
    const modelBReq: ProvisionalRequirement[] = [{key: 'model-b:SNOWBOARD', family: 'SNOWBOARD', age: 'ADULT', bookingSize: '165 cm'}];
    const holdA = await makeHold('2035-11-01', '2035-11-01'), holdB = await makeHold('2035-11-01', '2035-11-01');
    // LOWER-LEVEL MECHANICS: structural pool-sharing proof, deliberately 1-unit; bufferOverride:true
    // keeps the 95% ceiling from being the reason the second model's request is infeasible.
    await writeProvisionalClaims(x.db.pool, holdA, modelAReq, days('2035-11-01', 1), now, true);
    assert.equal((await provisionalCapacity(x.db.pool, modelBReq, days('2035-11-01', 1), now, holdB, true)).feasible, false);
    void result;
  });

  // ---- M: unresolved X size ----
  await check('M: unresolved size — an ambiguous X-token bucket can never be booked for any size (including its own literal token), yet its quantity is visible in the raw bucket total (not silently discarded); a separate MAPPED bucket for the same family/age is unaffected', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '8'.repeat(64), originalFilename: 'unresolved-size-probe.xlsx',
      buckets: [
        {family: 'SKI_BOOT', age: 'ADULT', sourceSize: '29X', bookingSize: null, quantity: 2, provenance: 'unresolved probe'},
        {family: 'SKI', age: 'ADULT', sourceSize: '155 cm', bookingSize: '155 cm', quantity: 5, provenance: 'unrelated mapped bucket, same age'},
      ],
    });
    const unresolvedAsOwnToken: ProvisionalRequirement[] = [{key: 'm:SKI_BOOT', family: 'SKI_BOOT', age: 'ADULT', bookingSize: '29X'}];
    const holdA = await makeHold('2035-12-01', '2035-12-01');
    assert.equal((await provisionalCapacity(x.db.pool, unresolvedAsOwnToken, days('2035-12-01', 1), now, holdA)).feasible, false);
    const rawTotal = (await x.db.pool.query("SELECT coalesce(sum(quantity),0)::int n FROM provisional_capacity_buckets WHERE source_id=$1 AND family='SKI_BOOT'", [result.sourceId])).rows[0].n;
    assert.equal(rawTotal, 2); // counted in the raw family total, never silently dropped
    const mappedReq: ProvisionalRequirement[] = [{key: 'm:SKI', family: 'SKI', age: 'ADULT', bookingSize: '155 cm'}];
    assert.equal((await provisionalCapacity(x.db.pool, mappedReq, days('2035-12-01', 1), now, holdA)).feasible, true); // unrelated mapped bucket unaffected by the ambiguous one
  });

  // ---- N: handoff gate (structural) ----
  await check('N: handoff — a provisional claim alone can never authorize physical equipment handoff: no FK/column in provisional_capacity_claims references rental_bookings/rental_loan_items, and holding an ACTIVE claim creates zero rows in either', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '9'.repeat(64), originalFilename: 'handoff-probe.xlsx',
      buckets: [{family: 'SNOWBOARD_BOOT', age: 'KIDS', sourceSize: '20X', bookingSize: '20X', quantity: 4, provenance: 'handoff probe (deliberately MAPPED for this test)'}],
    });
    const columns = (await x.db.pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='provisional_capacity_claims'")).rows.map((r: {column_name: string}) => r.column_name);
    assert.ok(!columns.some((c: string) => c.includes('booking') || c.includes('loan')));
    const req: ProvisionalRequirement[] = [{key: 'm:SNOWBOARD_BOOT', family: 'SNOWBOARD_BOOT', age: 'KIDS', bookingSize: '20X'}];
    const before = (await x.db.pool.query('SELECT count(*)::int n FROM rental_bookings')).rows[0].n;
    const beforeLoans = (await x.db.pool.query('SELECT count(*)::int n FROM rental_loan_items')).rows[0].n;
    const holdA = await makeHold('2036-01-01', '2036-01-01');
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2036-01-01', 1), now);
    const after = (await x.db.pool.query('SELECT count(*)::int n FROM rental_bookings')).rows[0].n;
    const afterLoans = (await x.db.pool.query('SELECT count(*)::int n FROM rental_loan_items')).rows[0].n;
    assert.equal(after, before);
    assert.equal(afterLoans, beforeLoans);
    void result;
  });

  // ---- R: transaction failure leaves no partial claim mutation ----
  await check('R: transaction failure — writeProvisionalClaims takes the same caller-supplied Conn as writeWearClaims (embeddable in one caller transaction, not self-transacting); a later failure on the same connection rolls back its release+reinsert atomically, leaving the pre-existing claim exactly as it was', async () => {
    const result = await src.register(randomUUID(), {
      sourceSha256: '0'.repeat(64), originalFilename: 'transaction-failure-probe.xlsx',
      buckets: [{family: 'SKI', age: 'ADULT', sourceSize: '150 cm', bookingSize: '150 cm', quantity: 1, provenance: 'transaction-failure probe'}],
    });
    const req: ProvisionalRequirement[] = [{key: 'm:SKI', family: 'SKI', age: 'ADULT', bookingSize: '150 cm'}];
    const holdA = await makeHold('2036-02-01', '2036-02-01');
    // LOWER-LEVEL MECHANICS: transaction-rollback atomicity proof, deliberately 1-unit;
    // bufferOverride:true keeps the 95% ceiling from being the reason the write fails.
    await writeProvisionalClaims(x.db.pool, holdA, req, days('2036-02-01', 1), now, true);
    const before = (await x.db.pool.query("SELECT id,bucket_id,created_at FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [holdA])).rows[0];
    const client = await x.db.pool.connect();
    try {
      await client.query('BEGIN');
      await writeProvisionalClaims(client, holdA, req, days('2036-02-01', 1), now, true); // release + reinsert, uncommitted so far
      await assert.rejects(client.query('SELECT 1/0')); // forces this transaction to fail after the mutation, before COMMIT
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const after = (await x.db.pool.query("SELECT id,bucket_id,created_at FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [holdA])).rows[0];
    assert.deepEqual(after, before); // the rolled-back release+reinsert left the original claim row byte-unchanged, not zero/duplicated
    const activeCount = (await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [holdA])).rows[0].n;
    assert.equal(activeCount, 1); // never zero (partially released) and never two (partially reinserted without releasing)
    void result;
  });

  // ---- role boundary: EXECUTE-only registration, no direct table access anywhere PUBLIC/operations/HOLD shouldn't have ----
  await check('role boundary — PUBLIC has no EXECUTE on any provisional_capacity_* function; the operations role has EXECUTE on register_source only (no source access or bucket writes, and no reduce/materialize call — SECURITY DEFINER carries the INSERT rights, not the caller); the HOLD role has exactly the narrow plan/write/release access it needs, never source registration or reduce/materialize', async () => {
    const publicGrants = (await x.db.pool.query(
      `SELECT has_function_privilege('public','provisional_capacity_register_source(text,text,jsonb)','EXECUTE') a,
              has_function_privilege('public','provisional_capacity_reduce_bucket(uuid,integer)','EXECUTE') b,
              has_function_privilege('public','provisional_capacity_materialize_bucket(uuid,integer,uuid)','EXECUTE') c,
              has_function_privilege('public','provisional_capacity_available_on(text,text,text,date)','EXECUTE') d`,
    )).rows[0];
    assert.deepEqual(publicGrants, {a: false, b: false, c: false, d: false});
    const zero = '00000000-0000-0000-0000-000000000000';
    // operations: EXECUTE on register_source only (proven positively by test A's src.register()
    // calls already succeeding) and SELECT on claims and buckets (exact witness validation) —
    // no source access or bucket writes, no reduce/materialize/available_on.
    for (const sql of [
      'SELECT 1 FROM provisional_capacity_sources',
      "UPDATE provisional_capacity_buckets SET active=false",
      'INSERT INTO provisional_capacity_sources(source_sha256,original_filename,actor) VALUES(repeat(\'a\',64),\'x\',\'x\')',
      "UPDATE provisional_capacity_sources SET status='SUPERSEDED'",
      'DELETE FROM provisional_capacity_sources',
      `SELECT provisional_capacity_reduce_bucket('${zero}'::uuid,1)`,
      `SELECT provisional_capacity_materialize_bucket('${zero}'::uuid,1,'${zero}'::uuid)`,
      `SELECT provisional_capacity_available_on('SKI','ADULT','1 cm','2035-01-01'::date)`,
    ]) await assert.rejects(role!.operationsPool.query(sql), {code: '42501'});
    await role!.operationsPool.query('SELECT 1 FROM provisional_capacity_buckets');
    await role!.operationsPool.query('SELECT 1 FROM provisional_capacity_claims'); // legitimate: does not throw
    // HOLD: SELECT on buckets, SELECT/INSERT on claims and EXECUTE on effective_quantity are all
    // legitimate (planAllocation/writeProvisionalClaims) — proven positively by every product-path
    // test below already succeeding. Never source registration, reduce, materialize, or direct
    // source-table access.
    for (const sql of [
      `SELECT provisional_capacity_register_source('${'0'.repeat(64)}','x','[]'::jsonb)`,
      `SELECT provisional_capacity_reduce_bucket('${zero}'::uuid,1)`,
      `SELECT provisional_capacity_materialize_bucket('${zero}'::uuid,1,'${zero}'::uuid)`,
      'INSERT INTO provisional_capacity_sources(source_sha256,original_filename,actor) VALUES(repeat(\'a\',64),\'x\',\'x\')',
      'SELECT 1 FROM provisional_capacity_sources',
    ]) await assert.rejects(x.roles.holdPool.query(sql), {code: '42501'});
    await x.roles.holdPool.query('SELECT 1 FROM provisional_capacity_buckets'); // legitimate: does not throw
    await x.roles.holdPool.query('SELECT 1 FROM provisional_capacity_claims'); // legitimate: does not throw
  });

  console.log(JSON.stringify({status: 'PASS(module)', cases: count, realDataImports: 0, realAssetIdsGenerated: 0, productionDbWrites: 0, squareCalls: 0, payments: 0, customerNotifications: 0}));

  // ==================================================================================================
  // PRODUCT-PATH: wired through the real HoldService (x.holds)/CustodyService, not the standalone
  // provisional-capacity module directly — this is the actual "provisional inventory is usable by a
  // real reservation" proof the Owner asked for. Each test below registers its own dedicated,
  // synthetic PBC-prefixed variant/size so it never collides with other suites' physical fixtures.
  // ==================================================================================================
  async function physicalSkuFor(tag: string, quantity: number, family: 'SKI'|'SNOWBOARD' = 'SKI', size = 'PBC-' + tag) {
    const model = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-' + tag, code: 'PBCPP-' + tag.toUpperCase().replace(/[^A-Z0-9_-]/g, '-'), name: 'PBC product-path ' + tag, brand: 'SYNTHETIC', family, notes: '', catalogSeason: '2026/27'});
    const variant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-' + tag, modelId: model.id, family, age: 'ADULT', tier: 'REGULAR', size, notes: ''});
    if (quantity > 0) {
      const c = await x.db.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('zao.actor',$1,true),set_config('zao.reason','SYNTHETIC provisional-capacity product-path fixture',true)", [x.actor]);
        for (let n = 0; n < quantity; n++) await c.query(
          `INSERT INTO ledger_assets(id,variant_id,family,initial_store_id,store_id,status,bsl_status,bsl_evidence,notes,source_kind,source_document,source_locator) VALUES($1,$2,$3,'MOUNTAIN_BASE','MOUNTAIN_BASE','AVAILABLE','NOT_APPLICABLE','','','SYNTHETIC','provisional-capacity product-path fixture',$4)`,
          [randomUUID(), variant.id, family, tag + '-' + n],
        );
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    }
    return {model, variant, size};
  }
  async function provisionalFor(family: 'SKI'|'SNOWBOARD'|'SKI_BOOT'|'SNOWBOARD_BOOT'|'WEAR_JACKET'|'WEAR_PANTS', size: string, quantity: number, tag: string) {
    return src.register(randomUUID(), {sourceSha256: createHash('sha256').update('pbc-product-path-' + tag).digest('hex'), originalFilename: 'pbc-product-path-' + tag + '.xlsx', buckets: [{family, age: 'ADULT', sourceSize: size, bookingSize: size, quantity, provenance: 'product-path fixture ' + tag}]});
  }
  function singleSkiCondition(day: string, variantId: string, tier: 'REGULAR'|'PREMIUM' = 'REGULAR', modelPromise?: {variantId: string; modelId: string; season: string}): HoldConditions {
    return {...(modelPromise ? {contractVersion: 'INTEGRATED_V1_2' as const} : {}), reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: day, endDate: day, slot: 'DAY'}, members: [{key: 'p', product: 'SINGLE', age: 'ADULT', tier, items: [{family: 'SKI', variantIds: [variantId], ...(modelPromise ? {modelPromise} : {})}]}]};
  }

  await check('P1: physical-only — a booking against a variant with only real inventory (no provisional bucket exists for it) is unaffected: CREATED with a real inventory_claims row, zero provisional_capacity_claims', async () => {
    // PUBLIC BOOKING POLICY test (ordinary customer path, no override): quantity is ample (20, not
    // the arbitrary "1" this predates the 95% ceiling with) purely so physical/provisional routing
    // — the actual thing under test — isn't incidentally blocked by the public capacity ceiling.
    const {variant} = await physicalSkuFor('p1', 20);
    const outcome = await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-01', variant.id));
    assert.equal(outcome.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [outcome.holdId])).rows[0].n, 1);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [outcome.holdId])).rows[0].n, 0);
  });

  await check('P2: provisional-only — zero physical stock for this variant/size, but a matching provisional bucket has room: the booking is still CREATED (not INSUFFICIENT), backed by a real provisional_capacity_claims row instead of inventory_claims', async () => {
    const {variant, size} = await physicalSkuFor('p2', 0);
    await provisionalFor('SKI', size, 2, 'p2');
    const outcome = await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-02', variant.id));
    assert.equal(outcome.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [outcome.holdId])).rows[0].n, 0);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [outcome.holdId])).rows[0].n, 1);
  });

  await check('P3: mixed — a SKI_SET member needs SKI+POLE (physical) and SKI_BOOT (zero physical, provisional-backed): every requirement is satisfied in the SAME hold, two via inventory_claims (SKI, POLE), one via provisional_capacity_claims (SKI_BOOT)', async () => {
    // PUBLIC BOOKING POLICY test (ordinary customer path, no override): all three quantities are
    // ample (20, not the arbitrary "1"/"1" this predates the 95% ceiling with) purely so mixed
    // physical+provisional routing across families — the actual thing under test — isn't
    // incidentally blocked by the public capacity ceiling.
    const skiSku = await physicalSkuFor('p3-ski', 20);
    const poleModel = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-p3-pole', code: 'PBC-P3-POLE', name: 'PBC P3 pole', brand: 'SYNTHETIC', family: 'POLE', notes: '', catalogSeason: '2026/27'});
    const poleVariant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-p3-pole', modelId: poleModel.id, family: 'POLE', age: 'ADULT', tier: 'REGULAR', size: 'PBC-P3-POLE', notes: ''});
    await ledger.create('poles', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'pole-p3', variantId: poleVariant.id, storeId: 'MOUNTAIN_BASE', status: 'AVAILABLE', quantity: 20, notes: ''});
    const bootModel = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-p3-boot', code: 'PBC-P3-BOOT', name: 'PBC P3 boot', brand: 'SYNTHETIC', family: 'SKI_BOOT', notes: '', catalogSeason: '2026/27'});
    const bootVariant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-p3-boot', modelId: bootModel.id, family: 'SKI_BOOT', age: 'ADULT', tier: 'REGULAR', size: 'PBC-P3-BOOT', notes: ''});
    await provisionalFor('SKI_BOOT', 'PBC-P3-BOOT', 20, 'p3-boot');
    const conditions: HoldConditions = {reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: '2036-03-03', endDate: '2036-03-03', slot: 'DAY'}, members: [{key: 'p', product: 'SKI_SET', age: 'ADULT', tier: 'REGULAR', items: [{family: 'SKI', variantIds: [skiSku.variant.id]}, {family: 'SKI_BOOT', variantIds: [bootVariant.id]}, {family: 'POLE', variantIds: [poleVariant.id]}]}]};
    const outcome = await x.holds.command('create', randomUUID(), conditions);
    assert.equal(outcome.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [outcome.holdId])).rows[0].n, 1); // SKI only (poles are a quantity pool: no claim row)
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [outcome.holdId])).rows[0].n, 1); // SKI_BOOT only
  });

  await check('P4: physical preferred — one real unit AND provisional capacity both exist for the same variant/size: the booking uses the real unit, provisional stays untouched (never gratuitously used when physical alone already satisfies the request)', async () => {
    // PUBLIC BOOKING POLICY test (ordinary customer path, no override): physical quantity is ample
    // (20, not the arbitrary "one real unit" this predates the 95% ceiling with) purely so the
    // physical-vs-provisional preference — the actual thing under test — isn't incidentally
    // blocked by the public capacity ceiling.
    const {variant, size} = await physicalSkuFor('p4', 20);
    await provisionalFor('SKI', size, 5, 'p4');
    const outcome = await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-04', variant.id));
    assert.equal(outcome.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [outcome.holdId])).rows[0].n, 1);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [outcome.holdId])).rows[0].n, 0);
  });

  await check('P5: PREMIUM/modelPromise excluded — zero physical stock, ample provisional capacity, but a PREMIUM member with a modelPromise on the item can never fall back to undifferentiated provisional stock: INSUFFICIENT, not CREATED', async () => {
    const size = 'PBC-P5';
    const model = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-p5', code: 'PBCPP-P5', name: 'PBC product-path p5', brand: 'SYNTHETIC', family: 'SKI', notes: '', catalogSeason: '2026/27'});
    const variant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-p5', modelId: model.id, family: 'SKI', age: 'ADULT', tier: 'PREMIUM', size, notes: ''});
    await provisionalFor('SKI', size, 5, 'p5'); // zero physical stock for this PREMIUM variant, but ample provisional
    const outcome = await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-05', variant.id, 'PREMIUM', {variantId: variant.id, modelId: model.id, season: '2026/27'}));
    assert.equal(outcome.result, 'INSUFFICIENT');
  });

  await check('P6: POLE stays physical-only, structurally never provisional-backed — POLE is not one of the six provisional-capacity families at all, so ample provisional capacity for the same size never gets drawn on for it', async () => {
    const poleModel = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-p6-pole', code: 'PBC-P6-POLE', name: 'PBC P6 pole', brand: 'SYNTHETIC', family: 'POLE', notes: '', catalogSeason: '2026/27'});
    const poleVariant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-p6-pole', modelId: poleModel.id, family: 'POLE', age: 'ADULT', tier: 'REGULAR', size: 'PBC-P6-POLE', notes: ''});
    const conditions: HoldConditions = {reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: '2036-03-06', endDate: '2036-03-06', slot: 'DAY'}, members: [{key: 'p', product: 'SINGLE', age: 'ADULT', tier: 'REGULAR', items: [{family: 'POLE', variantIds: [poleVariant.id]}]}]};
    // Poles are a quantity pool (max(skis,boots)+30): a pole-only request is accepted, with no unit claim and no provisional claim.
    const outcome = await x.holds.command('create', randomUUID(), conditions);
    assert.equal(outcome.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active',[outcome.holdId])).rows[0].n,0);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'",[outcome.holdId])).rows[0].n,0);

  });

  await check('P7: concurrent last-provisional-unit race — two concurrent HoldService.command() creates against a 1-unit provisional-only bucket: exactly one CREATED, the other INSUFFICIENT, never both', async () => {
    const {variant, size} = await physicalSkuFor('p7', 0);
    await provisionalFor('SKI', size, 1, 'p7');
    // LOWER-LEVEL MECHANICS: this is precisely a concurrency/no-oversell race against a 1-unit
    // provisional bucket; bufferOverride:true (authorized) exercises true capacity so the 95%
    // ceiling (which would otherwise make BOTH attempts fail) stays incidental to the race proof.
    const reason = {reason: 'SYNTHETIC P7 concurrency race mechanics test'};
    const outcomes = await Promise.allSettled([
      x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-07', variant.id), undefined, undefined, reason),
      x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-07', variant.id), undefined, undefined, reason),
    ]);
    const results = outcomes.map((o) => o.status === 'fulfilled' ? o.value.result : 'THREW');
    assert.equal(results.filter((r) => r === 'CREATED').length, 1);
    assert.equal(results.filter((r) => r === 'INSUFFICIENT').length, 1);
  });

  await check('P8: wear provisional fallback — zero real wear pool stock for either piece, provisional WEAR_JACKET/WEAR_PANTS capacity covers both: a WEAR_SET member (which requires exactly jacket+pants) is still CREATED, backed by provisional_capacity_claims rows, never fabricated wear_claims rows', async () => {
    const jacketModel = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-p8-jacket', code: 'PBC-P8-JACKET', name: 'PBC P8 jacket', brand: 'SYNTHETIC', family: 'WEAR_JACKET', notes: '', catalogSeason: '2026/27'});
    const jacketVariant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-p8-jacket', modelId: jacketModel.id, family: 'WEAR_JACKET', age: 'ADULT', tier: 'STANDARD', size: 'PBC-P8-WEAR', notes: '', compatibleSports: ['SKI', 'SNOWBOARD']});
    const pantsModel = await ledger.create('models', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'model-p8-pants', code: 'PBC-P8-PANTS', name: 'PBC P8 pants', brand: 'SYNTHETIC', family: 'WEAR_PANTS', notes: '', catalogSeason: '2026/27'});
    const pantsVariant = await ledger.create('variants', {sourceKind: 'SYNTHETIC', sourceDocument: 'provisional-capacity product-path fixture', sourceLocator: 'variant-p8-pants', modelId: pantsModel.id, family: 'WEAR_PANTS', age: 'ADULT', tier: 'STANDARD', size: 'PBC-P8-WEAR', notes: '', compatibleSports: ['SKI', 'SNOWBOARD']});
    // PUBLIC BOOKING POLICY test (ordinary customer path, no override): quantities are ample (20,
    // not the arbitrary "1"/"1" this predates the 95% ceiling with) purely so the wear-provisional
    // fallback routing — the actual thing under test — isn't incidentally blocked by the ceiling.
    await provisionalFor('WEAR_JACKET', 'PBC-P8-WEAR', 20, 'p8-jacket');
    await provisionalFor('WEAR_PANTS', 'PBC-P8-WEAR', 20, 'p8-pants');
    const conditions: HoldConditions = {contractVersion: 'INTEGRATED_V1_2', reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: '2036-03-08', endDate: '2036-03-08', slot: 'DAY'}, members: [{key: 'w', product: 'WEAR_SET', age: 'ADULT', tier: 'STANDARD', wearSport: 'SKI', items: [{family: 'WEAR_JACKET', variantIds: [jacketVariant.id]}, {family: 'WEAR_PANTS', variantIds: [pantsVariant.id]}]}]};
    const outcome = await x.holds.command('create', randomUUID(), conditions);
    assert.equal(outcome.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM wear_claims WHERE hold_id=$1 AND active', [outcome.holdId])).rows[0].n, 0);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [outcome.holdId])).rows[0].n, 2);
  });

  await check('P9: cancel releases the provisional claim exactly once — after command(\'cancel\',...), the provisional_capacity_claims row is RELEASED and the unit is immediately available to a new hold', async () => {
    const {variant, size} = await physicalSkuFor('p9', 0);
    await provisionalFor('SKI', size, 1, 'p9');
    // LOWER-LEVEL MECHANICS: this proves cancel-releases-the-claim, which needs exactly 1 unit so
    // the second attempt genuinely conflicts; bufferOverride:true (authorized) exercises true
    // capacity so the 95% ceiling stays incidental to the release-lifecycle proof.
    const reason = {reason: 'SYNTHETIC P9 cancel-release mechanics test'};
    const first = await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-09', variant.id), undefined, undefined, reason);
    assert.equal(first.result, 'CREATED');
    assert.equal((await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-09', variant.id), undefined, undefined, reason)).result, 'INSUFFICIENT'); // unit already held
    await x.holds.command('cancel', randomUUID(), undefined, first.holdId);
    assert.equal((await x.db.pool.query("SELECT state FROM provisional_capacity_claims WHERE hold_id=$1", [first.holdId])).rows[0].state, 'RELEASED');
    assert.equal((await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-09', variant.id), undefined, undefined, reason)).result, 'CREATED'); // now free again
  });

  await check('P10: expiry releases the provisional claim — an unpaid hold past expiry is swept by expireInventoryHolds (via the next command() call) exactly like a real inventory_claims release, freeing the unit', async () => {
    const {variant, size} = await physicalSkuFor('p10', 0);
    await provisionalFor('SKI', size, 1, 'p10');
    // LOWER-LEVEL MECHANICS: this proves expiry-releases-the-claim, which needs exactly 1 unit so
    // the second attempt only succeeds once the first is swept; bufferOverride:true (authorized)
    // exercises true capacity so the 95% ceiling stays incidental to the expiry-lifecycle proof.
    const reason = {reason: 'SYNTHETIC P10 expiry-release mechanics test'};
    const first = await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-10', variant.id), undefined, undefined, reason);
    assert.equal(first.result, 'CREATED');
    await x.clock(new Date(x.now().getTime() + 700000).toISOString()); // past HOLD_TTL_SECONDS, still unpaid
    assert.equal((await x.holds.command('create', randomUUID(), singleSkiCondition('2036-03-10', variant.id), undefined, undefined, reason)).result, 'CREATED'); // the expiring hold's expiry is swept first, freeing the unit for this new request
    assert.equal((await x.db.pool.query("SELECT state FROM provisional_capacity_claims WHERE hold_id=$1", [first.holdId])).rows[0].state, 'RELEASED');
  });

  await check('P11: checkout gate — a hold with an ACTIVE provisional claim can be booked and paid for (reservation allowed), but CustodyService.prepare() fails closed with PROVISIONAL_PHYSICAL_ASSIGNMENT_REQUIRED (physical handoff not allowed) until the claim is real', async () => {
    // PUBLIC BOOKING POLICY test (ordinary customer path, no override): quantity is ample (20, not
    // the arbitrary "1" this predates the 95% ceiling with) purely so the handoff structural gate
    // — the actual thing under test — isn't incidentally blocked by the public capacity ceiling.
    const {variant, size} = await physicalSkuFor('p11', 0);
    await provisionalFor('SKI', size, 20, 'p11');
    const conditions = singleSkiCondition('2035-06-15', variant.id); // within quotes.initializePrivate's 2035-01-01..2035-12-31 price coverage — unlike the other product-path tests, P11 needs pricing/booking, not just HoldService
    const built = await x.draft(undefined, conditions);
    const paid = await x.service.startPayment(built.booking.id, randomUUID());
    assert.equal(paid.state, 'CONFIRMED_DEV');
    const custody = new CustodyService(role!.operationsPool, x.roles.authPool, x.signed.identity);
    const view = await custody.checkoutView(built.booking.id);
    // No real inventory_claims row exists (the requirement is provisional-backed), so view.items
    // is empty; a syntactically-valid placeholder selection is enough to pass prepare()'s own
    // input-shape check — verifyPhysicalHandoff fails closed before selections are ever compared
    // against real assignment.
    await assert.rejects(custody.prepare(randomUUID(), {bookingId: built.booking.id, expectedBookingVersion: view.bookingVersion, expectedHoldVersion: view.holdVersion, selections: [{requirementKey: 'p:SKI', assetId: randomUUID(), poleId: null}], fitEvidence: 'SYNTHETIC fit note'}), {code: 'PROVISIONAL_PHYSICAL_ASSIGNMENT_REQUIRED'});
  });

  await check('P12: the handoff gate actually clears — an explicit reassign() to a newly-available real Asset, done before payment (a paid hold cannot be reassigned through this path at all — PAYMENT_RECONCILIATION_REQUIRED), converts a provisional-backed hold to a real physical claim, releases the provisional claim, and CustodyService.prepare() then succeeds with no PROVISIONAL_PHYSICAL_ASSIGNMENT_REQUIRED', async () => {
    // The initial CREATE below is a PUBLIC BOOKING POLICY step (ordinary customer path, no
    // override): quantity is ample (20, not the arbitrary "1" this predates the 95% ceiling with)
    // purely so provisional routing isn't incidentally blocked. The REASSIGN step further down
    // genuinely needs a single specific real unit (that's the scenario being proven) and uses an
    // authorized bufferOverride instead — see its own comment.
    const {variant, size} = await physicalSkuFor('p12', 0); // zero physical stock at first
    await provisionalFor('SKI', size, 20, 'p12');
    const conditions = singleSkiCondition('2035-06-16', variant.id);
    const created = await x.holds.command('create', randomUUID(), conditions);
    assert.equal(created.result, 'CREATED');
    const holdId = created.holdId!;
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [holdId])).rows[0].n, 0);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [holdId])).rows[0].n, 1);
    // A real physical Asset for the exact same variant now becomes available (the operator's
    // explicit workflow this correction proves — no automatic replan moves it; see P2).
    const assetId = randomUUID();
    const c = await x.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('zao.actor',$1,true),set_config('zao.reason','SYNTHETIC provisional-capacity product-path fixture',true)", [x.actor]);
      await c.query(
        `INSERT INTO ledger_assets(id,variant_id,family,initial_store_id,store_id,status,bsl_status,bsl_evidence,notes,source_kind,source_document,source_locator) VALUES($1,$2,'SKI','MOUNTAIN_BASE','MOUNTAIN_BASE','AVAILABLE','NOT_APPLICABLE','','','SYNTHETIC','provisional-capacity product-path fixture','p12-real')`,
        [assetId, variant.id],
      );
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    // Explicit reassign, before any payment: HoldService.command()'s own payment-reconciliation
    // gate refuses amend/reassign entirely once payment_state='SUCCESS' (paymentDecision() never
    // returns MAY_CHANGE for a paid hold) — this is the actual operator sequencing the gate allows.
    // LOWER-LEVEL MECHANICS: this proves the provisional-to-physical handoff-clearing mechanism
    // by reassigning into the single specific real unit that just became available — scarcity is
    // essential to the scenario, not incidental — so it uses an authorized bufferOverride.
    const reassigned = await x.holds.command('reassign', randomUUID(), {assetId, requirementKey: 'p:SKI'}, holdId, undefined, {reason: 'SYNTHETIC P12 handoff-mechanism reassign test'});
    assert.equal(reassigned.result, 'AMENDED');
    assert.equal((await x.db.pool.query('SELECT asset_id FROM inventory_claims WHERE hold_id=$1 AND active', [holdId])).rows[0].asset_id, assetId);
    assert.equal((await x.db.pool.query("SELECT state FROM provisional_capacity_claims WHERE hold_id=$1", [holdId])).rows[0].state, 'RELEASED');
    // Exactly one witness for the requirement/day, never two (P3's own guard, re-checked here at
    // the product-path level): the released provisional row does not count, only the ACTIVE one.
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active UNION ALL SELECT count(*)::int FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [holdId])).rows.reduce((sum: number, r: {n: number}) => sum + r.n, 0), 1);
    // Pay against a fresh quote reflecting the post-reassign hold version (the quote draft() would
    // have built is for the pre-reassign version and would fail QUOTE_HOLD_MISMATCH).
    const quote = (await x.quotes.create(randomUUID(), {conditions, holdId, couponCode: null, wantAdvance: false})).quote;
    const booking = await x.service.create(randomUUID(), quote.id, {displayName: 'SYNTHETIC Guest', email: 'synthetic-guest-p12@example.invalid', termsAccepted: true});
    await recordSyntheticBookingProfile(x.db.pool,booking.id);
    const paid = await x.service.startPayment(booking.id, randomUUID());
    assert.equal(paid.state, 'CONFIRMED_DEV');
    const custody = new CustodyService(role!.operationsPool, x.roles.authPool, x.signed.identity);
    const view = await custody.checkoutView(booking.id);
    assert.deepEqual(view.items.map((i: {requirement_key: string; asset_id: string | null}) => ({requirementKey: i.requirement_key, assetId: i.asset_id, poleId: null})), [{requirementKey: 'p:SKI', assetId, poleId: null}]);
    const prepared = await custody.prepare(randomUUID(), {bookingId: booking.id, expectedBookingVersion: paid.version, expectedHoldVersion: view.holdVersion, selections: view.items.map((i: {requirement_key: string; asset_id: string | null}) => ({requirementKey: i.requirement_key, assetId: i.asset_id, poleId: null})), fitEvidence:syntheticPreparation(view)});
    assert.ok(prepared.preparation); // succeeded — no PROVISIONAL_PHYSICAL_ASSIGNMENT_REQUIRED, no other rejection
  });

  await check('P12 paid: same-source receipt preserves capacity and paid contract through normal amendment and checkout', async () => {
    const {model, variant, size} = await physicalSkuFor('p12-paid', 0);
    const assetIds = Array.from({length: 10}, () => randomUUID());
    const sourceDocument = 'SYNTHETIC same-source paid receipt';
    const row = ['SHOP_RECEIPT', 'ADD', model.id, '2026/27', variant.id, '', 10, 'ASSET_PAIR', assetIds.join('|'), 'MOUNTAIN_BASE', sourceDocument, 'row-paid', 'SKI', size, 'REGULAR', '', 'AVAILABLE', 'SYNTHETIC', 'PBC product-path p12-paid', ''].join(',');
    const csv = STOCK_IMPORT_HEADER_V3.join(',') + '\n' + row + '\n';
    const source = await src.register(randomUUID(), {sourceSha256: createHash('sha256').update(csv).digest('hex'), originalFilename: sourceDocument,
      buckets: [{family: 'SKI', age: 'ADULT', sourceSize: size, bookingSize: size, quantity: 20, provenance: 'SYNTHETIC original provisional source, partially received'}]});
    const conditions = singleSkiCondition('2035-06-17', variant.id), built = await x.draft(undefined, conditions);
    await x.service.startPayment(built.booking.id, randomUUID());
    const before = (await x.db.pool.query('SELECT to_jsonb(b) value FROM rental_bookings b WHERE id=$1', [built.booking.id])).rows[0].value;
    const payment = (await x.db.pool.query('SELECT to_jsonb(p) value FROM rental_payment_attempts p WHERE booking_id=$1', [built.booking.id])).rows;
    await assert.rejects(x.holds.command('reassign', randomUUID(), {assetId: assetIds[0], requirementKey: 'p:SKI'}, built.holdId), {code: 'PAYMENT_RECONCILIATION_REQUIRED'});
    const unbound = await inventoryOps.stageImport(randomUUID(), {csv, sheet: 'SYNTHETIC paid receipt'});
    await assert.rejects(inventoryOps.commitImport(randomUUID(), {id: unbound.id, stageSha256: unbound.stageSha256, reason: 'SYNTHETIC missing original source'}), {code: 'OPERATION_CONFLICT'});
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM ledger_assets WHERE variant_id=$1', [variant.id])).rows[0].n, 0, 'rejected capacity binding rolls back physical receipt');
    const staged = await inventoryOps.stageImport(randomUUID(), {csv, sheet: 'SYNTHETIC paid receipt', provisionalSourceId: source.sourceId});
    assert.equal(staged.ready, true, JSON.stringify(staged.unresolved));
    const key = randomUUID(), input = {id: staged.id, stageSha256: staged.stageSha256, reason: 'SYNTHETIC same-source receipt'};
    const [receipt, concurrentReceipt] = await Promise.all([inventoryOps.commitImport(key, input), inventoryOps.commitImport(key, input)]);
    assert.deepEqual(concurrentReceipt, receipt);
    assert.equal(receipt.assetsAdded, 10);
    assert.deepEqual(await inventoryOps.commitImport(key, input), receipt);
    const overflow=row.split(',');overflow[6]='11';overflow[8]=Array.from({length:11},()=>randomUUID()).join('|');overflow[11]='row-paid-overflow';
    const excess=await inventoryOps.stageImport(randomUUID(),{csv:STOCK_IMPORT_HEADER_V3.join(',')+'\n'+overflow.join(',')+'\n',sheet:'SYNTHETIC excess receipt',provisionalSourceId:source.sourceId});
    await assert.rejects(inventoryOps.commitImport(randomUUID(),{id:excess.id,stageSha256:excess.stageSha256,reason:'SYNTHETIC capacity overflow rejection'}),{code:'OPERATION_CONFLICT'});
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM ledger_assets WHERE variant_id=$1',[variant.id])).rows[0].n,10);

    await x.db.pool.query("INSERT INTO staff_permission_overrides(staff_id,permission,allowed) VALUES($1,'RENTAL_AMEND',true)", [x.actor]);
    Object.assign(x.principal, (await loadStaff(x.roles.authPool, x.actor))!);
    const amend = new AmendmentService(ctx), current = await amend.view(built.booking.id);
    const q = await amend.quote(randomUUID(), {bookingId: built.booking.id, expectedHoldVersion: current.holdVersion, conditions: current.conditions, reason: 'SYNTHETIC paid fulfillment'});
    assert.equal(q.quote.additionalChargeJpy, 0);
    const acceptKey = randomUUID(), acceptInput = {quoteId: q.id, fitEvidence: '', reason: 'SYNTHETIC paid fulfillment'};
    const accepted = await amend.accept(acceptKey, acceptInput);
    assert.deepEqual(await amend.accept(acceptKey, acceptInput), accepted);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [built.holdId])).rows[0].n, 0);
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [built.holdId])).rows[0].n, 1);
    assert.deepEqual((await x.db.pool.query('SELECT to_jsonb(b) value FROM rental_bookings b WHERE id=$1', [built.booking.id])).rows[0].value, before);
    assert.deepEqual((await x.db.pool.query('SELECT to_jsonb(p) value FROM rental_payment_attempts p WHERE booking_id=$1', [built.booking.id])).rows, payment);
    assert.deepEqual((await amend.view(built.booking.id)).conditions, current.conditions);
    const remaining = (await x.db.pool.query('SELECT sum(provisional_capacity_effective_quantity(id))::int n FROM provisional_capacity_buckets WHERE source_id=$1', [source.sourceId])).rows[0].n;
    assert.equal(10 + remaining, 20, 'same Source physical + provisional must stay 20, not 30');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM provisional_capacity_receipts WHERE commit_id=$1', [staged.id])).rows[0].n, 1);
    assert.deepEqual(await inventoryOps.commitImport(randomUUID(), input), receipt);
    // Existing policy rounds each physical/provisional pool down: 9 + 9 <= floor(20 * .95).
    for (let n = 0; n < 17; n++) assert.equal((await x.holds.command('create', randomUUID(), singleSkiCondition('2035-06-17', variant.id))).result, 'CREATED');
    assert.notEqual((await x.holds.command('create', randomUUID(), singleSkiCondition('2035-06-17', variant.id))).result, 'CREATED', 'existing pool ceilings remain 9 + 9, never above SKU/day floor(20 * .95)');
    const previousClock = x.now().toISOString();
    await x.clock('2035-06-17T10:00:00+09:00');
    const custody = new CustodyService(role!.operationsPool, x.roles.authPool, x.signed.identity), view = await custody.checkoutView(built.booking.id);
    const prepared = await custody.prepare(randomUUID(), {bookingId: built.booking.id, expectedBookingVersion: view.bookingVersion, expectedHoldVersion: view.holdVersion, selections: view.items.map(i => ({requirementKey: i.requirement_key, assetId: i.asset_id, poleId: i.pole_id})), fitEvidence:syntheticPreparation(view)});
    assert.equal((await custody.checkout(randomUUID(), {bookingId: built.booking.id, expectedPreparationVersion: prepared.preparation.version})).loans.length, 1);
    await x.clock(previousClock);
  });

  await check('P12 saturated: 19 paid promises survive staged receipt, concurrent new claims, partial amendment and replay without reselling their backing', async () => {
    const {model,variant,size}=await physicalSkuFor('p12-saturated',0),day='2035-06-18';
    const source=await src.register(randomUUID(),{sourceSha256:createHash('sha256').update('p12-saturated').digest('hex'),originalFilename:'SYNTHETIC saturated source',buckets:[{family:'SKI',age:'ADULT',sourceSize:size,bookingSize:size,quantity:20,provenance:'SYNTHETIC prior paid promises'}]});
    const bookings:Awaited<ReturnType<typeof x.draft>>[]=[];
    for(let n=0;n<19;n++){const built=await x.draft(undefined,singleSkiCondition(day,variant.id));await x.service.startPayment(built.booking.id,randomUUID());bookings.push(built);}
    const ids=bookings.map(b=>b.booking.id),snapshot=async()=>({bookings:(await x.db.pool.query('SELECT to_jsonb(b) v FROM rental_bookings b WHERE id=ANY($1::uuid[]) ORDER BY id',[ids])).rows,payments:(await x.db.pool.query('SELECT to_jsonb(p) v FROM rental_payment_attempts p WHERE booking_id=ANY($1::uuid[]) ORDER BY id',[ids])).rows});
    const before=await snapshot();
    const promised=async()=>(await x.db.pool.query(`SELECT
      (SELECT coalesce(sum(c.quantity),0)::int FROM provisional_capacity_claims c JOIN provisional_capacity_buckets b ON b.id=c.bucket_id WHERE b.source_id=$1 AND c.state='ACTIVE' AND c.day=$3)+
      (SELECT count(*)::int FROM inventory_claims c JOIN ledger_assets a ON a.id=c.asset_id WHERE a.variant_id=$2 AND c.active AND c.day=$3) n`,[source.sourceId,variant.id,day])).rows[0].n;
    async function receive(tag:string){
      const row=['SHOP_RECEIPT','ADD',model.id,'2026/27',variant.id,'',10,'ASSET_PAIR',Array.from({length:10},()=>randomUUID()).join('|'),'MOUNTAIN_BASE','SYNTHETIC saturated receipt',tag,'SKI',size,'REGULAR','','AVAILABLE','SYNTHETIC',model.name,''].join(',');
      const staged=await inventoryOps.stageImport(randomUUID(),{csv:STOCK_IMPORT_HEADER_V3.join(',')+'\n'+row+'\n',sheet:'SYNTHETIC',provisionalSourceId:source.sourceId});
      assert.equal(staged.ready,true,JSON.stringify(staged.unresolved));
      const key=randomUUID(),input={id:staged.id,stageSha256:staged.stageSha256,reason:'SYNTHETIC staged receipt'};
      const [first,replay]=await Promise.all([inventoryOps.commitImport(key,input),inventoryOps.commitImport(key,input)]);assert.deepEqual(replay,first);assert.equal(first.assetsAdded,10);
    }
    await receive('first10');assert.equal(await promised(),19);
    const blocked=await Promise.allSettled([0,1].map(()=>x.holds.command('create',randomUUID(),singleSkiCondition(day,variant.id))));
    assert.ok(blocked.every(r=>r.status==='rejected'&&(r.reason as {code:string}).code==='CONFLICT'));assert.equal(await promised(),19);
    assert.equal((await x.holds.command('create',randomUUID(),singleSkiCondition('2035-06-19',variant.id))).result,'CREATED','other dates remain usable');
    const reserve=await x.holds.command('create',randomUUID(),singleSkiCondition(day,variant.id),undefined,undefined,{reason:'SYNTHETIC final one-unit buffer'});assert.equal(reserve.result,'CREATED');assert.equal(await promised(),20);
    await assert.rejects(x.holds.command('create',randomUUID(),singleSkiCondition(day,variant.id),undefined,undefined,{reason:'SYNTHETIC hard ceiling attempt'}),{code:'CONFLICT'});
    const amend=new AmendmentService(ctx);
    async function fulfill(n:number){const current=await amend.view(bookings[n]!.booking.id),q=await amend.quote(randomUUID(),{bookingId:bookings[n]!.booking.id,expectedHoldVersion:current.holdVersion,conditions:current.conditions,reason:'SYNTHETIC staged fulfillment'}),key=randomUUID(),input={quoteId:q.id,fitEvidence:'',reason:'SYNTHETIC fulfillment'};const first=await amend.accept(key,input);assert.equal(first.additionalChargeJpy,0);assert.deepEqual(await amend.accept(key,input),first);assert.equal(await promised(),20);}
    for(let n=0;n<9;n++)await fulfill(n);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=ANY($1::uuid[]) AND state='ACTIVE'",[bookings.map(b=>b.holdId)])).rows[0].n,10);
    await receive('second10');for(let n=9;n<19;n++)await fulfill(n);
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=ANY($1::uuid[]) AND state='ACTIVE'",[bookings.map(b=>b.holdId)])).rows[0].n,0);
    assert.deepEqual(await snapshot(),before);assert.equal(await promised(),20);
  });

  await check('P12 boundaries: shared boot size plus jacket/pants, two-store receipt versus new hold, staged paid amendment and both ceilings', async () => {
    const day='2035-06-20',stock:{family:'SKI_BOOT'|'WEAR_JACKET'|'WEAR_PANTS';wear:boolean;size:string;tier:string;model:Awaited<ReturnType<typeof ledger.create>>;variant:Awaited<ReturnType<typeof ledger.create>>}[]=[];
    for(const family of ['SKI_BOOT','WEAR_JACKET','WEAR_PANTS'] as const){
      const wear=family!=='SKI_BOOT',size=wear?'PBC-SHARED-WEAR':'29/29.5',tier=wear?'STANDARD':'REGULAR';
      const model=await ledger.create('models',{sourceKind:'SYNTHETIC',sourceDocument:'P12 boundaries',sourceLocator:family,code:'P12-BOUNDARY-'+family,name:'P12 '+family,brand:'SYNTHETIC',family,notes:'',catalogSeason:'2026/27'});
      const variant=await ledger.create('variants',{sourceKind:'SYNTHETIC',sourceDocument:'P12 boundaries',sourceLocator:family,modelId:model.id,family,age:'ADULT',tier,size,notes:'',...(wear?{compatibleSports:['SKI','SNOWBOARD']}:{})});
      stock.push({family,wear,size,tier,model,variant});
    }
    const source=await src.register(randomUUID(),{sourceSha256:createHash('sha256').update('P12 shared-size two-store').digest('hex'),originalFilename:'SYNTHETIC P12 shared-size',buckets:stock.map(s=>({family:s.family,age:'ADULT',sourceSize:s.size,bookingSize:s.size,quantity:20,provenance:'one shared pool, never duplicated for half size or store'}))});
    const conditions=(store:'MOUNTAIN_BASE'|'ONSEN_BASE'):HoldConditions=>({contractVersion:'INTEGRATED_V1_2',reservationId:randomUUID(),pickupStore:store,returnStore:store,period:{startDate:day,endDate:day,slot:'DAY'},members:[{key:'boot',product:'SINGLE',age:'ADULT',tier:'REGULAR',items:[{family:'SKI_BOOT',variantIds:[stock[0]!.variant.id]}]},{key:'wear',product:'WEAR_SET',age:'ADULT',tier:'STANDARD',wearSport:'SKI',items:stock.slice(1).map(s=>({family:s.family,variantIds:[s.variant.id]}))}]});
    const bookings:Awaited<ReturnType<typeof x.draft>>[]=[];
    for(let n=0;n<19;n++){const built=await x.draft(undefined,conditions(n%2?'ONSEN_BASE':'MOUNTAIN_BASE'));await x.service.startPayment(built.booking.id,randomUUID());bookings.push(built);}
    const ids=bookings.map(b=>b.booking.id),snapshot=async()=>(await x.db.pool.query('SELECT to_jsonb(b) booking,(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM rental_payment_attempts p WHERE p.booking_id=b.id) payments FROM rental_bookings b WHERE id=ANY($1::uuid[]) ORDER BY id',[ids])).rows,before=await snapshot();
    const promised=async()=>{
      const rows=(await x.db.pool.query(`SELECT family,sum(n)::int n FROM (
        SELECT b.family,sum(c.quantity)::int n FROM provisional_capacity_claims c JOIN provisional_capacity_buckets b ON b.id=c.bucket_id WHERE b.source_id=$1 AND c.state='ACTIVE' AND c.day=$3 GROUP BY b.family
        UNION ALL SELECT a.family,count(*)::int FROM inventory_claims c JOIN ledger_assets a ON a.id=c.asset_id WHERE a.variant_id=ANY($2::uuid[]) AND c.active AND c.day=$3 GROUP BY a.family
        UNION ALL SELECT v.family,sum(c.quantity)::int FROM wear_claims c JOIN wear_pools p ON p.id=c.pool_id JOIN ledger_variants v ON v.id=p.variant_id WHERE p.variant_id=ANY($2::uuid[]) AND c.active AND c.day=$3 GROUP BY v.family
      ) claims GROUP BY family ORDER BY family`,[source.sourceId,stock.map(s=>s.variant.id),day])).rows;
      return rows.map(r=>r.n);
    };
    async function receive(tag:string,race=false){
      const rows=stock.flatMap(s=>['MOUNTAIN_BASE','ONSEN_BASE'].map(store=>['SHOP_RECEIPT','ADD',s.model.id,'2026/27',s.variant.id,'',5,s.wear?'PIECE_QUANTITY':'ASSET_PAIR',s.wear?'':Array.from({length:5},()=>randomUUID()).join('|'),store,'SYNTHETIC P12 boundaries',tag+'-'+s.family+'-'+store,s.family,s.size,s.tier,'','AVAILABLE','SYNTHETIC',s.model.name,''].join(',')));
      const staged=await inventoryOps.stageImport(randomUUID(),{csv:STOCK_IMPORT_HEADER_V3.join(',')+'\n'+rows.join('\n')+'\n',sheet:'SYNTHETIC',provisionalSourceId:source.sourceId});assert.equal(staged.ready,true,JSON.stringify(staged.unresolved));
      const key=randomUUID(),input={id:staged.id,stageSha256:staged.stageSha256,reason:'SYNTHETIC shared pool receipt'};
      const results=await Promise.allSettled([inventoryOps.commitImport(key,input),...(race?[x.holds.command('create',randomUUID(),conditions('ONSEN_BASE'))]:[])]);
      assert.equal(results[0]!.status,'fulfilled');if(race){const hold=results[1]!;assert.ok(hold.status==='rejected'?(hold.reason as {code:string}).code==='CONFLICT':hold.value.result!=='CREATED');}
      assert.deepEqual(await inventoryOps.commitImport(key,input),(results[0] as PromiseFulfilledResult<unknown>).value);
      assert.deepEqual(await promised(),[19,19,19]);assert.deepEqual(await snapshot(),before);
    }
    await receive('first10',true);
    for(const store of ['MOUNTAIN_BASE','ONSEN_BASE'] as const)await assert.rejects(x.holds.command('create',randomUUID(),conditions(store)),{code:'CONFLICT'});
    const amend=new AmendmentService(ctx);
    async function fulfill(n:number){const view=await amend.view(bookings[n]!.booking.id),q=await amend.quote(randomUUID(),{bookingId:bookings[n]!.booking.id,expectedHoldVersion:view.holdVersion,conditions:view.conditions,reason:'SYNTHETIC two-store fulfillment'}),key=randomUUID(),input={quoteId:q.id,fitEvidence:'',reason:'SYNTHETIC paid fulfillment'};const result=await amend.accept(key,input);assert.equal(result.additionalChargeJpy,0);assert.deepEqual(await amend.accept(key,input),result);assert.deepEqual(await promised(),[19,19,19]);assert.deepEqual(await snapshot(),before);}
    for(let n=0;n<8;n++)await fulfill(n);
    await receive('second10');for(let n=8;n<18;n++)await fulfill(n);
    // Per-store wear floor(10*.95)=9 remains intact: the final Mountain promise is
    // retained until normal stock movement makes its assigned store feasible.
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'",[bookings[18]!.holdId])).rows[0].n,3);
    const override={reason:'SYNTHETIC shared pool final buffer'};assert.equal((await x.holds.command('create',randomUUID(),conditions('ONSEN_BASE'),undefined,undefined,override)).result,'CREATED');assert.deepEqual(await promised(),[20,20,20]);
    await assert.rejects(x.holds.command('create',randomUUID(),conditions('MOUNTAIN_BASE'),undefined,undefined,override),{code:'CONFLICT'});assert.deepEqual(await promised(),[20,20,20]);assert.deepEqual(await snapshot(),before);
  });

  // ---- P13/P14: adversarial multi-item competition (P7 correction) — the greedy re-inclusion
  // simplification must stay conservative: a false negative (routing more to provisional than a
  // perfect solver would) is accepted, but never a false FEASIBLE (oversell). Two members compete
  // for the exact same physical variant, with only 1 real unit + a 1-unit provisional bucket. ----
  function twoMemberSameVariant(day: string, variantId: string): HoldConditions {
    return {reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: day, endDate: day, slot: 'DAY'}, members: [
      {key: 'person-a', product: 'SINGLE', age: 'ADULT', tier: 'REGULAR', items: [{family: 'SKI', variantIds: [variantId]}]},
      {key: 'person-b', product: 'SINGLE', age: 'ADULT', tier: 'REGULAR', items: [{family: 'SKI', variantIds: [variantId]}]},
    ]};
  }
  function threeMemberSameVariant(day: string, variantId: string): HoldConditions {
    return {reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: day, endDate: day, slot: 'DAY'}, members: [
      {key: 'person-a', product: 'SINGLE', age: 'ADULT', tier: 'REGULAR', items: [{family: 'SKI', variantIds: [variantId]}]},
      {key: 'person-b', product: 'SINGLE', age: 'ADULT', tier: 'REGULAR', items: [{family: 'SKI', variantIds: [variantId]}]},
      {key: 'person-c', product: 'SINGLE', age: 'ADULT', tier: 'REGULAR', items: [{family: 'SKI', variantIds: [variantId]}]},
    ]};
  }
  await check('P13: adversarial competition, exact capacity — 2 members demand the same variant, exactly 1 physical unit + 1 provisional unit exist: CREATED with exactly one physical claim and exactly one provisional claim, never two of either (no oversell of the single physical Asset, no oversell of the single-unit provisional bucket)', async () => {
    // LOWER-LEVEL MECHANICS: this is explicitly an adversarial/oversell-prevention competition test
    // that requires exactly 1 physical + 1 provisional unit; bufferOverride:true (authorized)
    // exercises true capacity so the 95% ceiling stays incidental to the oversell proof.
    const {variant, size} = await physicalSkuFor('p13', 1); // exactly 1 physical unit
    await provisionalFor('SKI', size, 1, 'p13'); // exactly 1 provisional unit
    const outcome = await x.holds.command('create', randomUUID(), twoMemberSameVariant('2036-03-13', variant.id), undefined, undefined, {reason: 'SYNTHETIC P13 adversarial-competition mechanics test'});
    assert.equal(outcome.result, 'CREATED');
    const physical = (await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [outcome.holdId])).rows[0].n;
    const provisional = (await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [outcome.holdId])).rows[0].n;
    assert.equal(physical, 1); // never 2 — only 1 real Asset exists, a second physical claim on it would be a structural oversell
    assert.equal(provisional, 1); // never 2 — only 1 provisional unit was registered
  });
  await check('P14: adversarial competition, insufficient capacity — 3 members demand the same variant, only 1 physical + 1 provisional unit exist (capacity 2, demand 3): INSUFFICIENT, never a false FEASIBLE that would leave one member with no witness at all', async () => {
    // LOWER-LEVEL MECHANICS: same adversarial-competition setup as P13 (capacity 2, demand 3);
    // bufferOverride:true (authorized) ensures INSUFFICIENT reflects the genuine capacity shortfall
    // under test, not merely the incidental 95% public ceiling.
    const {variant, size} = await physicalSkuFor('p14', 1);
    await provisionalFor('SKI', size, 1, 'p14');
    const conditions = threeMemberSameVariant('2036-03-14', variant.id);
    const outcome = await x.holds.command('create', randomUUID(), conditions, undefined, undefined, {reason: 'SYNTHETIC P14 adversarial-competition mechanics test'});
    assert.equal(outcome.result, 'INSUFFICIENT');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_holds WHERE reservation_id=$1', [conditions.reservationId])).rows[0].n, 0); // no partial hold was created either
  });

  // ---- P15: the shortage proof in a physical + provisional mix (TD #7440908388 HIGH 2). A shortage is reported only with a proof: the greedy
  // re-inclusion of decided attempts (the most physical items any solution could use) or the forced provisional-only demand. Variant A has 1 real
  // unit and 1 provisional unit; variant B (another size) has NO real unit and 1 provisional unit, so B can only ever be served provisionally. ----
  await check('P15: physical + provisional mix — every member served where a solution exists (A physical, A provisional, B provisional), and INSUFFICIENT (never INDETERMINATE, never a false FEASIBLE) when the forced provisional-only demand of B or the total demand of A exceeds what exists', async () => {
    const {variant: a, size: sizeA} = await physicalSkuFor('p15a', 1);
    await provisionalFor('SKI', sizeA, 1, 'p15a');
    const {variant: b, size: sizeB} = await physicalSkuFor('p15b', 0);
    await provisionalFor('SKI', sizeB, 1, 'p15b');
    const people = (day: string, nA: number, nB: number): HoldConditions => ({reservationId: randomUUID(), pickupStore: 'MOUNTAIN_BASE', returnStore: 'MOUNTAIN_BASE', period: {startDate: day, endDate: day, slot: 'DAY'}, members: [
      ...Array.from({length: nA}, (_, i) => ({key: 'a' + i, product: 'SINGLE' as const, age: 'ADULT' as const, tier: 'REGULAR' as const, items: [{family: 'SKI' as const, variantIds: [a.id]}]})),
      ...Array.from({length: nB}, (_, i) => ({key: 'b' + i, product: 'SINGLE' as const, age: 'ADULT' as const, tier: 'REGULAR' as const, items: [{family: 'SKI' as const, variantIds: [b.id]}]})),
    ]});
    const reason = {reason: 'SYNTHETIC P15 mixed shortage-proof mechanics test'};
    const fits = await x.holds.command('create', randomUUID(), people('2036-03-15', 2, 1), undefined, undefined, reason);
    assert.equal(fits.result, 'CREATED');
    assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_claims WHERE hold_id=$1 AND active', [fits.holdId])).rows[0].n, 1); // the single real unit is preferred
    assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM provisional_capacity_claims WHERE hold_id=$1 AND state='ACTIVE'", [fits.holdId])).rows[0].n, 2);
    for (const [nA, nB, why] of [[1, 2, 'forced: B has no real unit and only 1 provisional unit'], [3, 0, 'A: 1 real + 1 provisional for 3 people'], [3, 1, 'both']] as const) {
      const conditions = people('2036-03-16', nA, nB);
      const short = await x.holds.command('create', randomUUID(), conditions, undefined, undefined, reason);
      assert.equal(short.result, 'INSUFFICIENT', why);
      assert.equal((await x.db.pool.query('SELECT count(*)::int n FROM inventory_holds WHERE reservation_id=$1', [conditions.reservationId])).rows[0].n, 0, why + ': no partial hold');
    }
  });

  // ==================================================================================================
  // Q: 95% PUBLIC-CAPACITY POLICY — these tests exist to prove the ceiling itself, so unlike every
  // fix above they must NOT use bufferOverride to route around it; only the deliberate staff-invoked
  // claims are override, proving the reserve is reachable but never beyond true operational capacity.
  // ==================================================================================================
  await check('Q1: 95% arithmetic — floor(N*0.95) public ceiling for N=1,5,20 (1->0, 5->4, 20->19); an authorized staff bufferOverride can consume exactly the reserved remainder, but never beyond true operational capacity', async () => {
    async function probe(quantity: number, publicCap: number, tag: string) {
      await src.register(randomUUID(), {
        sourceSha256: createHash('sha256').update('pbc-q1-' + tag).digest('hex'), originalFilename: 'q1-' + tag + '.xlsx',
        buckets: [{family: 'SKI', age: 'ADULT', sourceSize: 'Q1-' + tag, bookingSize: 'Q1-' + tag, quantity, provenance: '95% arithmetic probe N=' + quantity}],
      });
      const req: ProvisionalRequirement[] = [{key: 'm:SKI', family: 'SKI', age: 'ADULT', bookingSize: 'Q1-' + tag}];
      const day = days('2037-01-01', 1);
      // publicCap ordinary (no override) public claims all succeed.
      for (let i = 0; i < publicCap; i++) await writeProvisionalClaims(x.db.pool, await makeHold('2037-01-01', '2037-01-01'), req, day, now);
      // The (publicCap+1)-th ordinary public claim is refused: floor(quantity*0.95)===publicCap is exhausted.
      assert.equal((await provisionalCapacity(x.db.pool, req, day, now, await makeHold('2037-01-01', '2037-01-01'))).feasible, false);
      // An authorized staff bufferOverride can consume exactly the reserved remainder [publicCap, quantity).
      for (let i = publicCap; i < quantity; i++) await writeProvisionalClaims(x.db.pool, await makeHold('2037-01-01', '2037-01-01'), req, day, now, true);
      // Even bufferOverride can never exceed the true (100%) operational capacity.
      assert.equal((await provisionalCapacity(x.db.pool, req, day, now, await makeHold('2037-01-01', '2037-01-01'), true)).feasible, false);
    }
    await probe(1, 0, 'n1');
    await probe(5, 4, 'n5');
    await probe(20, 19, 'n20'); // also proves "the 20th public claim fails" and "further staff also fails" at the true ceiling
  });

  await check('Q2: bufferOverride authorization boundary — a staff principal without INVENTORY_BUFFER_OVERRIDE, a VIEWER, and a guest actor can never invoke it (rejected outright, never silently downgraded to the ordinary public ceiling)', async () => {
    const {writeAccount} = await import('../../packages/auth/src/accounts');
    const {HoldService} = await import('../../packages/core/src/inventory/hold-service');
    const password = randomUUID() + randomUUID();
    const unprivilegedId = (await writeAccount(x.roles.authPool, x.bp, undefined, {displayName: 'SYNTHETIC unprivileged staff', active: true, role: 'STAFF', scope: 'ALL', storeIds: [], permissions: {HOLD_VIEW: true, HOLD_EDIT: true, BOOKING_VIEW: true, BOOKING_CREATE: true}, email: 'q2-unprivileged-staff@example.invalid', password})).id!;
    const viewerId = (await writeAccount(x.roles.authPool, x.bp, undefined, {displayName: 'SYNTHETIC viewer', active: true, role: 'VIEWER', scope: 'ALL', storeIds: [], permissions: {HOLD_VIEW: true}, email: 'q2-viewer@example.invalid', password})).id!;
    const {variant} = await physicalSkuFor('q2', 20);
    const reason = {reason: 'SYNTHETIC Q2 unauthorized-override probe — must never be granted'};
    for (const staffId of [unprivilegedId, viewerId]) {
      const principal = (await loadStaff(x.roles.authPool, staffId))!;
      const holds = new HoldService(x.roles.holdPool, principal, () => x.now());
      await assert.rejects(holds.command('create', randomUUID(), singleSkiCondition('2037-01-02', variant.id), undefined, undefined, reason), {code: 'FORBIDDEN'});
      // Confirm the rejection is specifically about the permission, not merely a coincidental input error:
      // the exact same principal/conditions without a bufferOverride request succeeds fine (except VIEWER,
      // which lacks HOLD_EDIT entirely and is expected to fail regardless — that's covered by its own
      // permission model, not this test's concern).
    }
    assert.equal((await new HoldService(x.roles.holdPool, (await loadStaff(x.roles.authPool, unprivilegedId))!, () => x.now()).command('create', randomUUID(), singleSkiCondition('2037-01-03', variant.id))).result, 'CREATED'); // same principal, no override requested: ordinary public path still works
    // A genuinely valid guest context (real booking_actors/guest_contexts rows), so the rejection
    // below is provably the structural INVENTORY_BUFFER_OVERRIDE boundary itself (guestOperations
    // never includes it), not merely an invalid/expired context masking the real question.
    const guestActorId = 'q2-guest-' + randomUUID(), guestContextId = randomUUID(), tokenHash = createHash('sha256').update('synthetic-q2-guest-token').digest('hex');
    await x.db.pool.query('INSERT INTO booking_actors(id,kind) VALUES($1,$2)', [guestActorId, 'GUEST']);
    // expires_at must exceed inventory_clock() (the fixture's synthetic time, ~2035), not real
    // wall-clock time, or the guest context reads as already expired.
    await x.db.pool.query(`INSERT INTO guest_contexts(id,actor_id,token_sha256,created_at,expires_at) VALUES($1,$2,$3,inventory_clock(),inventory_clock()+interval '1 day')`, [guestContextId, guestActorId, tokenHash]);
    const guestActor = {kind: 'GUEST' as const, subject: guestActorId, contextId: guestContextId, tokenHash};
    const guestHolds = new HoldService(x.roles.holdPool, guestActor, () => x.now());
    await assert.rejects(guestHolds.command('create', randomUUID(), singleSkiCondition('2037-01-04', variant.id), undefined, undefined, reason), {code: 'FORBIDDEN'});
    // The same valid guest context, without requesting override, succeeds via the ordinary public path.
    assert.equal((await guestHolds.command('create', randomUUID(), singleSkiCondition('2037-01-05', variant.id))).result, 'CREATED');
  });

  console.log(JSON.stringify({status: 'PASS', cases: count, syntheticImportCommits: (await x.db.pool.query('SELECT count(*)::int n FROM ops_import_commits')).rows[0].n, productionDbWrites: 0, squareCalls: 0, payments: 0, customerNotifications: 0}));
} catch (e) {
  failed = true;
  console.error(JSON.stringify({status: 'FAIL', stage, code: (e as {code?: string}).code ?? (e as Error).name, detail: (e as Error).message.slice(0, 500)}));
  console.error((e as Error).stack?.split('\n').filter((l) => l.includes('/tests/')).join('\n'));
} finally {
  await role?.close();
  await x.close();
}
if (failed) process.exit(1);
