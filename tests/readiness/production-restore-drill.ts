import {rewind0064} from '../fixtures/rewind-0064';
import {rewind0067} from '../fixtures/rewind-0067';
import assert from 'node:assert/strict';
import {randomBytes, createHash} from 'node:crypto';
import {chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {GetObjectCommand, type S3Client} from '@aws-sdk/client-s3';
import {Pool} from 'pg';
import * as age from 'age-encryption';
import {migrate, migrationPlan} from '../../packages/db/src/index';
import {EXPECTED_PRODUCTION_BUCKET, encryptFileToFileStreaming, fingerprintHost} from '../../scripts/production-backup';
import {
  DISPOSABLE_DATABASE_PATTERN, assertCustodyConfirmed, assertDisposableTarget, assertEmptyTarget, assertPgRestoreVersion, decryptBackupToFile,
  loadAgeIdentity, localCiphertextAdapter, r2FetchAdapter, runPgRestore, runRestoreDrill, selectCiphertextSource, neonAttributeVersionFilter, MAX_SQL_LINE_BYTES, verifyRestoredDatabase,
  type CustodyConfirmation, type DrillAdapters, type RestoreTarget,
} from '../../scripts/production-restore-drill';
import {expectedPre0054RegistrySha256, validateDrillResult} from '../../scripts/production-restore-evidence';
import {RECEIPT_LEDGER, expectedPre0056RegistrySha256, validatePre0056DrillResult} from '../../scripts/production-restore-evidence-pre0056';
import {expectedPre0059RegistrySha256, validatePre0059DrillResult} from '../../scripts/production-restore-evidence-pre0059';
import {expectedPre0062RegistrySha256, validatePre0062DrillResult} from '../../scripts/production-restore-evidence-pre0062';
import {expectedPre0063RegistrySha256, validatePre0063DrillResult} from '../../scripts/production-restore-evidence-pre0063';
import {expectedPre0064RegistrySha256, validatePre0064DrillResult} from '../../scripts/production-restore-evidence-pre0064';
import {criticalFingerprint} from '../../scripts/local-restore';
import {startIsolatedPostgres} from '../../scripts/postgres';

// Synthetic fixtures only: random bytes stand in for a pg_dump archive, an embedded loopback cluster stands in for
// the disposable restore target, and a shell script stands in for pg_restore. Nothing here touches R2 or Production,
// and none of it substitutes for a real Production restore drill.
let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> { await fn(); passed++; console.log(`PASS ${name}`); }
const rejects = (fn: () => Promise<unknown> | unknown, code: string) => assert.rejects(async () => { await fn(); }, (e: Error) => { assert.ok(e.message.startsWith(code), `${code} expected, got ${e.message}`); return true; });
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const exists = (p: string) => lstat(p).then(() => true, () => false);

const root = await mkdtemp(join(tmpdir(), 'zao-restore-drill-test-'));
const KEY = 'hourly/2026/10/04/2026-10-04T05-17-00-000Z.dump.age';
const SCHEDULED_AT = '2026-10-04T05:17:00.000Z';
let db: Awaited<ReturnType<typeof startIsolatedPostgres>> | undefined;
let failedStage = 'setup';
try {
  const identity = await age.generateIdentity();
  const recipient = await age.identityToRecipient(identity);
  const otherIdentity = await age.generateIdentity();
  const plainPath = join(root, 'fixture.dump'), cipherPath = join(root, 'fixture.dump.age');
  const plain = randomBytes(300_000);
  await writeFile(plainPath, plain);
  const enc = await encryptFileToFileStreaming(plainPath, cipherPath, recipient);
  assert.equal(enc.sha256, sha(plain));
  const custody: CustodyConfirmation = {status: 'CUSTODY_CONFIRMED', roundtrip: 'PASS', locations: 2, recipientSha256Prefix: sha(recipient).slice(0, 12)};
  const loopback = (database: string): RestoreTarget => ({host: '127.0.0.1', port: 55432, user: 'drill', password: 'SYNTHETIC_' + randomBytes(6).toString('hex'), database});

  failedStage = 'target identity';
  await check('target must be loopback, non-Production and an owned disposable zr_<12 hex> name', async () => {
    assertDisposableTarget(loopback('zr_abcdef012345'));
    for (const host of ['ep-synthetic-1.ap-southeast-1.aws.neon.tech', '10.0.0.5', 'db.internal', '0.0.0.0'])
      await rejects(() => assertDisposableTarget({...loopback('zr_abcdef012345'), host}), 'RESTORE_TARGET_NOT_LOOPBACK_REJECTED');
    await rejects(() => assertDisposableTarget(loopback('zr_abcdef012345'), fingerprintHost('127.0.0.1')), 'RESTORE_TARGET_IS_PRODUCTION_REJECTED');
    for (const database of ['neondb', 'zr_drill_abc123', 'zr_abcdef01234', 'zr_abcdef0123456', 'ZR_ABCDEF012345', 'zr_abcdef012345;drop', 'postgres'])
      await rejects(() => assertDisposableTarget(loopback(database)), 'RESTORE_TARGET_NOT_DISPOSABLE_NAME_REJECTED');
    await rejects(() => assertDisposableTarget({...loopback('zr_abcdef012345'), port: 80}), 'RESTORE_TARGET_PORT_REJECTED');
    await rejects(() => assertDisposableTarget({...loopback('zr_abcdef012345'), password: ''}), 'RESTORE_TARGET_CREDENTIAL_MISSING');
    assert.ok(DISPOSABLE_DATABASE_PATTERN.test('zr_0123456789ab'));
  });

  failedStage = 'identity file';
  await check('age identity file must be caller-owned 0600, regular, outside the checkout and hold exactly one key', async () => {
    const good = join(root, 'identity.txt');
    await writeFile(good, `# created: synthetic\n# public key: ${recipient}\n${identity}\n`, {mode: 0o600});
    assert.equal(await loadAgeIdentity(good, process.cwd()), identity);
    const loose = join(root, 'identity-loose.txt'); await writeFile(loose, identity + '\n', {mode: 0o600}); await chmod(loose, 0o644);
    await rejects(() => loadAgeIdentity(loose, process.cwd()), 'RESTORE_IDENTITY_FILE_INVALID');
    const link = join(root, 'identity-link.txt'); await symlink(good, link);
    await rejects(() => loadAgeIdentity(link, process.cwd()), 'RESTORE_IDENTITY_FILE_INVALID');
    const two = join(root, 'identity-two.txt'); await writeFile(two, identity + '\n' + otherIdentity + '\n', {mode: 0o600});
    await rejects(() => loadAgeIdentity(two, process.cwd()), 'RESTORE_IDENTITY_FILE_INVALID');
    const none = join(root, 'identity-none.txt'); await writeFile(none, 'not a key\n', {mode: 0o600});
    await rejects(() => loadAgeIdentity(none, process.cwd()), 'RESTORE_IDENTITY_FILE_INVALID');
    await rejects(() => loadAgeIdentity('identity.txt', process.cwd()), 'RESTORE_IDENTITY_FILE_INVALID');
    const inside = join(process.cwd(), '.local', 'restore-drill-test-' + randomBytes(4).toString('hex'));
    await mkdir(inside, {recursive: true});
    try { const f = join(inside, 'identity.txt'); await writeFile(f, identity + '\n', {mode: 0o600}); await rejects(() => loadAgeIdentity(f, process.cwd()), 'RESTORE_IDENTITY_FILE_INVALID'); }
    finally { await rm(inside, {recursive: true, force: true}); }
  });

  failedStage = 'custody gate';
  await check('Production-class decryption needs a custody confirmation bound to the same identity', async () => {
    await assertCustodyConfirmed(identity, custody);
    await rejects(() => assertCustodyConfirmed(otherIdentity, custody), 'RESTORE_CUSTODY_RECIPIENT_MISMATCH');
    await rejects(() => assertCustodyConfirmed(identity, undefined as never), 'RESTORE_CUSTODY_NOT_CONFIRMED');
    await rejects(() => assertCustodyConfirmed(identity, {...custody, status: 'NOT_CONFIRMED' as never}), 'RESTORE_CUSTODY_NOT_CONFIRMED');
    await rejects(() => assertCustodyConfirmed(identity, {...custody, roundtrip: 'FAIL' as never}), 'RESTORE_CUSTODY_NOT_CONFIRMED');
    await rejects(() => assertCustodyConfirmed(identity, {...custody, locations: 0}), 'RESTORE_CUSTODY_NOT_CONFIRMED');
    await rejects(() => assertCustodyConfirmed(identity, {...custody, recipientSha256Prefix: 'ZZZ'}), 'RESTORE_CUSTODY_NOT_CONFIRMED');
  });

  failedStage = 'decrypt';
  await check('decrypt verifies key, ciphertext integrity and plaintext hash, and never leaves unverified plaintext', async () => {
    const out = join(root, 'ok.dump');
    const r = await decryptBackupToFile({ciphertextPath: cipherPath, plaintextPath: out, identity, expectedSha256: sha(plain), expectedBytes: plain.length});
    // The ciphertext hash and size are those of the exact encrypted bytes the decrypter read.
    assert.deepEqual(r, {sha256: sha(plain), bytes: plain.length, ciphertextSha256: sha(await readFile(cipherPath)), ciphertextBytes: (await lstat(cipherPath)).size});
    assert.ok((await readFile(out)).equals(plain));
    await rm(out);
    const bad = join(root, 'bad.dump');
    await rejects(() => decryptBackupToFile({ciphertextPath: cipherPath, plaintextPath: bad, identity: otherIdentity, expectedSha256: sha(plain)}), 'RESTORE_WRONG_KEY_REJECTED');
    assert.equal(await exists(bad), false);
    const cipher = await readFile(cipherPath);
    const tampered = Buffer.from(cipher); tampered[tampered.length - 100] = tampered[tampered.length - 100]! ^ 0xff;
    const tamperedPath = join(root, 'tampered.age'); await writeFile(tamperedPath, tampered);
    await rejects(() => decryptBackupToFile({ciphertextPath: tamperedPath, plaintextPath: bad, identity, expectedSha256: sha(plain)}), 'RESTORE_CIPHERTEXT_INVALID');
    assert.equal(await exists(bad), false);
    const truncatedPath = join(root, 'truncated.age'); await writeFile(truncatedPath, cipher.subarray(0, cipher.length - 50));
    await rejects(() => decryptBackupToFile({ciphertextPath: truncatedPath, plaintextPath: bad, identity, expectedSha256: sha(plain)}), 'RESTORE_CIPHERTEXT_INVALID');
    assert.equal(await exists(bad), false);
    await rejects(() => decryptBackupToFile({ciphertextPath: cipherPath, plaintextPath: bad, identity, expectedSha256: sha('other')}), 'RESTORE_PLAINTEXT_INTEGRITY_MISMATCH');
    assert.equal(await exists(bad), false);
    await rejects(() => decryptBackupToFile({ciphertextPath: cipherPath, plaintextPath: bad, identity, expectedSha256: sha(plain), expectedBytes: plain.length + 1}), 'RESTORE_PLAINTEXT_INTEGRITY_MISMATCH');
    assert.equal(await exists(bad), false);
    await rejects(() => decryptBackupToFile({ciphertextPath: cipherPath, plaintextPath: bad, identity, expectedSha256: 'not-a-hash'}), 'RESTORE_EXPECTED_SHA256_INVALID');
    const existing = join(root, 'existing.dump'); await writeFile(existing, 'keep me');
    await rejects(() => decryptBackupToFile({ciphertextPath: cipherPath, plaintextPath: existing, identity, expectedSha256: sha(plain)}), 'RESTORE_PLAINTEXT_PATH_EXISTS');
    assert.equal(await readFile(existing, 'utf8'), 'keep me');
  });

  failedStage = 'pg_restore tool';
  await check('pg_restore must be an absolute executable of major 18 and runs with a sanitized environment and no password argument', async () => {
    const tool = join(root, 'tool'); await mkdir(tool);
    // pg_restore renders the archive to the --file it is given (no connection); psql (same directory) applies it in one transaction.
    const SQL = 'SET x = 1;\nCREATE TABLE public.t (a text);\nALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=104009728);\nCOPY public.t (a) FROM stdin;\nALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=1);\n\\.\n';
    const script = (version: string, exit: number, stderr: string) => `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) ${version}"; exit 0; fi\nd=$(dirname "$0")\nprintf '%s\\n' "$@" > "$d/args.txt"\nenv | sort > "$d/env.txt"\nwhile [ $# -gt 1 ]; do if [ "$1" = "--file" ]; then cp "${join(root, 'tool', 'rendered.fixture')}" "$2"; fi; shift; done\n${stderr ? `echo "${stderr}" >&2\n` : ''}exit ${exit}\n`;
    const psqlScript = (version: string, exit: number, stderr: string) => `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "psql (PostgreSQL) ${version}"; exit 0; fi\nd=$(dirname "$0")\nprintf '%s\\n' "$@" > "$d/psql-args.txt"\nenv | sort > "$d/psql-env.txt"\nwhile [ $# -gt 1 ]; do if [ "$1" = "--file" ]; then cp "$2" "$d/applied.sql"; fi; shift; done\n${stderr ? `echo "${stderr}" >&2\n` : ''}exit ${exit}\n`;
    await writeFile(join(tool, 'rendered.fixture'), SQL);
    const ok = join(tool, 'pg_restore'); await writeFile(ok, script('18.6', 0, ''), {mode: 0o755});
    await writeFile(join(tool, 'psql'), psqlScript('18.6', 0, ''), {mode: 0o755});
    assert.match(await assertPgRestoreVersion(ok), /^pg_restore \(PostgreSQL\) 18\.6$/);
    const old = join(tool, 'pg_restore17'); await writeFile(old, script('17.5', 0, ''), {mode: 0o755});
    await rejects(() => assertPgRestoreVersion(old), 'RESTORE_TOOL_VERSION_REJECTED');
    await rejects(() => assertPgRestoreVersion('pg_restore'), 'RESTORE_TOOL_PATH_INVALID');
    const noexec = join(tool, 'pg_restore_noexec'); await writeFile(noexec, script('18.6', 0, ''), {mode: 0o644});
    await rejects(() => assertPgRestoreVersion(noexec), 'RESTORE_TOOL_PATH_INVALID');
    const target = loopback('zr_abcdef012345');
    const work = join(root, 'restore-work'); await mkdir(work, {mode: 0o700});
    const dump = join(work, 'backup.dump'); await writeFile(dump, 'archive');
    process.env.AWS_SECRET_ACCESS_KEY = 'AMBIENT_SECRET_SHOULD_NOT_LEAK'; process.env.PGPASSWORD = 'AMBIENT_PGPASSWORD_SHOULD_NOT_LEAK';
    assert.deepEqual(await runPgRestore({pgRestorePath: ok, dumpPath: dump, target}), {removedNeonOptions: 1});
    delete process.env.AWS_SECRET_ACCESS_KEY; delete process.env.PGPASSWORD;
    const args = (await readFile(join(tool, 'args.txt'), 'utf8')).trim().split('\n'), env = await readFile(join(tool, 'env.txt'), 'utf8');
    for (const flag of ['--no-owner', '--no-acl', '--exit-on-error']) assert.ok(args.includes(flag), flag);
    assert.ok(!args.includes('--dbname') && !args.includes('--host'), 'pg_restore only renders; it never connects');
    assert.equal(args.at(-1), dump);
    assert.ok(!env.includes('PGPASSWORD') && !env.includes('AMBIENT_'), 'the rendering step has no password and no ambient secret');
    const pargs = (await readFile(join(tool, 'psql-args.txt'), 'utf8')).trim().split('\n'), penv = await readFile(join(tool, 'psql-env.txt'), 'utf8');
    for (const flag of ['--no-psqlrc', '--single-transaction', '--no-password']) assert.ok(pargs.includes(flag), flag);
    for (const v of ['ON_ERROR_STOP=1', 'VERBOSITY=sqlstate', 'SHOW_CONTEXT=never']) assert.ok(pargs.some((x, i) => x === v && pargs[i - 1] === '--set'), v);
    assert.equal(pargs[pargs.indexOf('--output') + 1], '/dev/null', 'query results are discarded, never collected');
    assert.equal(pargs[pargs.indexOf('--dbname') + 1], target.database);
    assert.ok(!pargs.join(' ').includes(target.password), 'password never on the command line');
    assert.ok(penv.includes('PGPASSWORD=' + target.password) && penv.includes('PGSSLMODE=disable'));
    assert.ok(!penv.includes('AMBIENT_'), 'ambient secrets are not inherited');
    const applied = await readFile(join(tool, 'applied.sql'), 'utf8');
    assert.ok(!applied.includes('ALTER COLUMN a SET (pg_attver=104009728)'), 'the Neon-only option is removed from the DDL');
    assert.ok(applied.includes('ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=1);\n\\.'), 'COPY data is passed through unchanged');
    assert.deepEqual(await readdir(work), ['backup.dump'], 'rendered SQL never outlives the restore');
    const failing = join(tool, 'psql_fail_dir'); await mkdir(failing);
    await writeFile(join(failing, 'pg_restore'), script('18.6', 0, ''), {mode: 0o755});
    await writeFile(join(failing, 'psql'), psqlScript('18.6', 3, 'connection failed password=' + target.password), {mode: 0o755});
    await assert.rejects(() => runPgRestore({pgRestorePath: join(failing, 'pg_restore'), dumpPath: dump, target}), (e: Error) => {
      assert.ok(e.message.startsWith('RESTORE_PG_RESTORE_FAILED')); assert.ok(!e.message.includes(target.password), 'failure output is redacted'); return true;
    });
    assert.deepEqual(await readdir(work), ['backup.dump'], 'rendered SQL is removed after a failure too');
    const oldPsql = join(tool, 'old_psql_dir'); await mkdir(oldPsql);
    await writeFile(join(oldPsql, 'pg_restore'), script('18.6', 0, ''), {mode: 0o755});
    await writeFile(join(oldPsql, 'psql'), psqlScript('17.5', 0, ''), {mode: 0o755});
    await rejects(() => runPgRestore({pgRestorePath: join(oldPsql, 'pg_restore'), dumpPath: dump, target}), 'RESTORE_TOOL_VERSION_REJECTED');
    assert.deepEqual(await readdir(work), ['backup.dump'], 'a rejected psql leaves nothing behind');
    const badRender = join(tool, 'render_fail_dir'); await mkdir(badRender);
    await writeFile(join(badRender, 'pg_restore'), script('18.6', 1, 'pg_restore: error: unsupported version'), {mode: 0o755});
    await writeFile(join(badRender, 'psql'), psqlScript('18.6', 0, ''), {mode: 0o755});
    await rejects(() => runPgRestore({pgRestorePath: join(badRender, 'pg_restore'), dumpPath: dump, target}), 'RESTORE_PG_RESTORE_FAILED');
    assert.deepEqual(await readdir(work), ['backup.dump'], 'a failed rendering leaves nothing behind');
  });

  // Runs the streaming filter over the given chunks exactly as the restore does (pipeline into a sink); returns the bytes and the count.
  async function filterBytes(chunks: Buffer[]): Promise<{out: Buffer; removed: number}> {
    const f = neonAttributeVersionFilter(), parts: Buffer[] = [];
    await pipeline(Readable.from(chunks), f.stream, new Writable({write(c: Buffer, _e, done) { parts.push(c); done(); }}));
    return {out: Buffer.concat(parts), removed: f.removed()};
  }
  const everySplit = async (input: Buffer) => { const results = [];
    for (const size of [1, 2, 3, 7, 64, input.length]) { const chunks: Buffer[] = []; for (let i = 0; i < input.length; i += size) chunks.push(input.subarray(i, i + size)); results.push(await filterBytes(chunks)); }
    return results; };

  await check('streaming filter: removes only the Neon pg_attver column option, byte-for-byte elsewhere (CR, multibyte, COPY data), at any chunk boundary', async () => {
    const body = [
      'SET client_encoding = \'UTF8\';', '\\restrict AbC123', 'CREATE FUNCTION public.f() RETURNS text LANGUAGE sql AS $$SELECT \'蔵王\'\r', '$$;',
      'CREATE TABLE public."t x" (a text, "b c" integer);',
      'ALTER TABLE ONLY public."t x" ALTER COLUMN a SET (pg_attver=104009728);',
      'ALTER TABLE ONLY public."t x" ALTER COLUMN "b c" SET (n_distinct=5, pg_attver=7);',
      'ALTER TABLE ONLY public."t x" ALTER COLUMN a SET (n_distinct=-1);',
      'COPY public."t x" (a, "b c") FROM stdin;', 'pg_attver=1\t1', 'ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=1);\t2', '\\\\.\t3', 'x\\.\t4', '\\.',
      'SELECT 1;', '\\unrestrict AbC123', ''].join('\n');
    const expected = body.replace('ALTER TABLE ONLY public."t x" ALTER COLUMN a SET (pg_attver=104009728);\n', '').replace('SET (n_distinct=5, pg_attver=7)', 'SET (n_distinct=5)');
    for (const r of await everySplit(Buffer.from(body, 'utf8'))) { assert.equal(r.removed, 2); assert.ok(r.out.equals(Buffer.from(expected, 'utf8')), r.out.toString('utf8')); }
    // No pg_attver anywhere (an older dump): the output is the input, byte for byte, also without a final LF.
    const plain = Buffer.from('CREATE TABLE public.t (a text);\r\nCOPY public.t (a) FROM stdin;\nα\\.\n\\.\nSELECT 1;', 'utf8');
    for (const r of await everySplit(plain)) { assert.equal(r.removed, 0); assert.ok(r.out.equals(plain)); }
  });

  await check('streaming filter: COPY data is forwarded as it arrives (no data row is buffered) and its size is not bounded', async () => {
    const f = neonAttributeVersionFilter(), seen: number[] = [];
    f.stream.on('data', (c: Buffer) => seen.push(c.length));
    const write = (b: Buffer) => new Promise<void>(r => f.stream.write(b, () => r()));
    await write(Buffer.from('COPY public.t (a) FROM stdin;\n'));
    const row = Buffer.alloc(MAX_SQL_LINE_BYTES + 1024 * 1024, 0x61);
    for (let i = 0; i < row.length; i += 1 << 20) { const before = seen.reduce((a, b) => a + b, 0); await write(row.subarray(i, i + (1 << 20))); assert.ok(seen.reduce((a, b) => a + b, 0) > before, 'each chunk of the unfinished row is emitted at once'); }
    await write(Buffer.from('\n\\.\n'));f.stream.end();await new Promise(r => f.stream.on('end', r));
    assert.equal(seen.reduce((a, b) => a + b, 0), 'COPY public.t (a) FROM stdin;\n'.length + row.length + 4);
  });

  await check('streaming filter fails closed on any other pg_attver shape, a foreign psql meta-command, an over-long SQL line or unterminated COPY data', async () => {
    for (const bad of ["SELECT 'pg_attver=1';", '-- pg_attver=1', 'ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=x);', 'ALTER TABLE public.t SET (pg_attver=1);',
      'ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=1) ;', 'ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=1);\r', 'ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver_x=1);'])
      await rejects(() => filterBytes([Buffer.from('SELECT 0;\n' + bad + '\nSELECT 2;\n')]), 'RESTORE_DUMP_UNSUPPORTED_OPTION');
    for (const meta of ['\\! rm -rf /tmp/x', '\\connect other', '\\restrict', '\\copy t from x'])
      await rejects(() => filterBytes([Buffer.from('SELECT 0;\n' + meta + '\n')]), 'RESTORE_DUMP_UNSUPPORTED_META_COMMAND');
    await rejects(() => filterBytes([Buffer.alloc(MAX_SQL_LINE_BYTES + 1, 0x61)]), 'RESTORE_DUMP_LINE_TOO_LONG');
    await rejects(() => filterBytes([Buffer.from('COPY public.t (a) FROM stdin;\n1\n2\n')]), 'RESTORE_DUMP_TRUNCATED');
  });

  await check('streaming filter tracks SQL context: a pg_attver look-alike inside a function body, string or comment is never edited (fails closed), at any chunk boundary', async () => {
    const attver = 'ALTER TABLE ONLY public.t ALTER COLUMN x SET (pg_attver=12);';
    const lookAlikes = [
      // PR75-RESTORE-CONTEXT-01 reproduction: the line is the content of a multi-line string inside a dollar-quoted function body.
      ['CREATE FUNCTION public.probe() RETURNS text LANGUAGE sql AS $function$', " SELECT '", attver, "';", '$function$;'],
      ['/* a block comment', attver, '*/'],
      ['/* nested /* comment */ still inside', attver, '*/'],
      ['CREATE FUNCTION public.p() RETURNS void LANGUAGE plpgsql AS $_$', attver, '$_$;'],
      ["SELECT 'one string", attver, "';"],
      ["SELECT E'escaped \\' quote", attver, "';"],
      ['SELECT 1 AS "multi', attver, '";'],
      ['SELECT 1', attver], // not the start of a new statement
    ];
    for (const lines of lookAlikes) {
      const input = Buffer.from(['SELECT 0;', ...lines, 'SELECT 2;', ''].join('\n'), 'utf8');
      for (const size of [1, 3, 7, input.length]) { const chunks: Buffer[] = []; for (let i = 0; i < input.length; i += size) chunks.push(input.subarray(i, i + size));
        await rejects(() => filterBytes(chunks), 'RESTORE_DUMP_UNSUPPORTED_OPTION'); }
    }
    for (const bad of ["ALTER TABLE ONLY public.t ALTER COLUMN a SET (x='a, pg_attver=1, b');", // the item is inside a string literal
      'ALTER TABLE ONLY public.a ALTER COLUMN b SET (n_distinct=1); ALTER TABLE ONLY public.c ALTER COLUMN d SET (pg_attver=1);', // two statements
      'ALTER TABLE ONLY public.t ALTER COLUMN a SET (pg_attver=1); -- trailing comment', 'SET standard_conforming_strings = off;'])
      await rejects(() => filterBytes([Buffer.from('SELECT 0;\n' + bad + '\nSELECT 2;\n')]), 'RESTORE_DUMP_UNSUPPORTED_OPTION');
    // SQL that ends inside an open string, dollar quote or comment is not a complete dump.
    for (const open of ["SELECT 'never closed\n", 'SELECT $q$ body\n', '/* open comment\n'])
      await rejects(() => filterBytes([Buffer.from('SELECT 0;\n' + open)]), 'RESTORE_DUMP_TRUNCATED');
    // Contexts that open and close across lines (and chunk boundaries) return to top level, after which a real option is still removed.
    const body = [
      "-- it's a comment with a quote", '/* block /* nested */ comment', "spanning ' lines */",
      'CREATE FUNCTION public.f() RETURNS text LANGUAGE plpgsql AS $function$', 'BEGIN', "  RETURN 'a;b ''q'' $x$ \\restrict', E'\\'';",
      '\\not a meta-command inside the body', 'COPY public.t (a) FROM stdin;', 'END', '$function$;',
      'CREATE TABLE public."we""ird;" (x text, "y $1" integer);', 'SELECT $1, a$b$c FROM t;',
      'ALTER TABLE ONLY public."we""ird;" ALTER COLUMN x SET (pg_attver=12);',
      'ALTER TABLE ONLY public."we""ird;" ALTER COLUMN "y $1" SET (n_distinct=5, pg_attver=3);',
      'COPY public."we""ird;" (x, "y $1") FROM stdin;', "it's\t1", '\\.', 'SELECT 1;', ''].join('\n');
    const expected = body.replace('ALTER TABLE ONLY public."we""ird;" ALTER COLUMN x SET (pg_attver=12);\n', '').replace('SET (n_distinct=5, pg_attver=3)', 'SET (n_distinct=5)');
    for (const r of await everySplit(Buffer.from(body, 'utf8'))) { assert.equal(r.removed, 2); assert.ok(r.out.equals(Buffer.from(expected, 'utf8')), r.out.toString('utf8')); }
  });

  failedStage = 'r2 adapter';
  await check('R2 adapter issues GetObject only, on the one pinned bucket, and streams to a new file', async () => {
    const sent: unknown[] = [];
    const client = {send: async (command: unknown) => { sent.push(command); return {Body: Readable.from([Buffer.from('ciphertext-bytes')])}; }} as unknown as S3Client;
    const fetch = r2FetchAdapter(client);
    const out = join(root, 'fetched.age');
    assert.deepEqual(await fetch(KEY, out), {bytes: 16});
    assert.equal(sent.length, 1); assert.ok(sent[0] instanceof GetObjectCommand);
    assert.deepEqual((sent[0] as GetObjectCommand).input, {Bucket: EXPECTED_PRODUCTION_BUCKET, Key: KEY});
    await assert.rejects(() => fetch(KEY, out)); // never overwrites
    assert.throws(() => r2FetchAdapter(client, 'another-bucket'), /RESTORE_BUCKET_MISMATCH_REJECTED/);
    await rejects(() => r2FetchAdapter({send: async () => ({})} as unknown as S3Client)(KEY, join(root, 'empty.age')), 'RESTORE_OBJECT_EMPTY');
  });

  failedStage = 'static boundary';
  await check('a local ciphertext file replaces the R2 read: regular caller-owned absolute file only, source untouched; exactly one source is accepted', async () => {
    const src = join(root, 'local-source.dump.age'); await copyFile(cipherPath, src);
    const out = join(root, 'local-copy.dump.age');
    const got = await localCiphertextAdapter(src)(KEY, out);
    assert.equal(got.bytes, (await lstat(src)).size); assert.equal(sha(await readFile(out)), sha(await readFile(cipherPath)));
    await rejects(() => localCiphertextAdapter(src)(KEY, out), 'EEXIST'); // never overwrites an existing work file
    const link = join(root, 'local-link.dump.age'); await symlink(src, link);
    await rejects(() => localCiphertextAdapter(link)(KEY, join(root, 'l1')), 'RESTORE_CIPHERTEXT_FILE_INVALID');
    await rejects(() => localCiphertextAdapter(root)(KEY, join(root, 'l2')), 'RESTORE_CIPHERTEXT_FILE_INVALID');
    const empty = join(root, 'empty.dump.age'); await writeFile(empty, '');
    await rejects(() => localCiphertextAdapter(empty)(KEY, join(root, 'l3')), 'RESTORE_CIPHERTEXT_FILE_INVALID');
    await rejects(() => localCiphertextAdapter('relative/path')(KEY, join(root, 'l4')), 'RESTORE_CIPHERTEXT_FILE_INVALID');
    assert.equal(selectCiphertextSource({ciphertextPath: src}), 'LOCAL'); assert.equal(selectCiphertextSource({r2: {}}), 'R2');
    for (const bad of [{}, {r2: {}, ciphertextPath: src}, {ciphertextPath: 'relative'}, {ciphertextPath: 5}]) assert.throws(() => selectCiphertextSource(bad as never), /RESTORE_INPUT_SOURCE_INVALID/);
  });

  await check('restore module has no R2 write/delete command, no Production connection and never reads the dump into memory', async () => {
    const source = await readFile(new URL('../../scripts/production-restore-drill.ts', import.meta.url), 'utf8');
    for (const forbidden of [/PutObject/, /DeleteObject/, /CopyObject/, /DeleteBucket/, /neon\.tech/, /sslmode=/i, /PRODUCTION_[A-Z_]*PASSWORD/, /readFile\([^)]*(dump|cipher|plain)/i])
      assert.ok(!forbidden.test(source), String(forbidden));
  });

  failedStage = 'drill with disposable cluster';
  db = await startIsolatedPostgres();
  const dbPassword = (db.pool.options as {password?: string}).password ?? '';
  async function newTarget(): Promise<RestoreTarget> {
    const database = 'zr_' + randomBytes(6).toString('hex');
    await db!.pool.query(`CREATE DATABASE ${database}`);
    return {host: '127.0.0.1', port: db!.identity.dbPort, user: db!.identity.user, password: dbPassword, database};
  }
  const openTarget = (t: RestoreTarget) => new Pool({host: t.host, port: t.port, user: t.user, password: t.password, database: t.database, max: 4});
  const counters = {fetch: 0, restore: 0};
  const times = [new Date('2026-10-04T05:30:00.000Z'), new Date('2026-10-04T05:30:42.000Z')];
  function adapters(restoreMutation?: (pool: Pool) => Promise<void>): DrillAdapters {
    let tick = 0;
    return {
      fetchCiphertext: async (_key, out) => { counters.fetch++; await copyFile(cipherPath, out); return {bytes: (await lstat(out)).size}; },
      // Stands in for pg_restore: the target ends up with the full migrated schema and registry, like a restored dump would.
      restore: async (_dump, target) => { counters.restore++; const p = openTarget(target); try { await migrate(p); await restoreMutation?.(p); } finally { await p.end(); } },
      openTarget, toolVersion: async () => 'pg_restore (PostgreSQL) 18.6 [synthetic stand-in]', now: () => times[Math.min(tick++, 1)]!,
    };
  }
  const work = join(root, 'drill-work'); await mkdir(work);
  const input = (target: RestoreTarget, extra: Partial<Parameters<typeof runRestoreDrill>[1]> = {}) =>
    ({dataClass: 'SYNTHETIC' as const, key: KEY, scheduledAt: SCHEDULED_AT, expected: {sha256: sha(plain), bytes: plain.length}, identity, target, workParent: work, ...extra});

  await check('synthetic drill passes: decrypt, restore, registry equal, relationships valid, counts only, no RPO/RTO approval, temp files gone', async () => {
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(), input(target), fingerprintHost('production.invalid'));
    assert.equal(result.status, 'DRILL_PASS'); assert.equal(result.dataClass, 'SYNTHETIC');
    assert.equal(result.plaintextSha256, sha(plain)); assert.equal(result.plaintextBytes, plain.length);
    assert.equal(result.verification.migrations, migrationPlan.length);
    assert.equal(result.ciphertextSha256, sha(await readFile(cipherPath))); assert.equal(result.ciphertextBytes, (await lstat(cipherPath)).size);
    assert.match(result.verification.registrySha256, /^[a-f0-9]{64}$/); assert.notEqual(result.verification.registrySha256, expectedPre0054RegistrySha256(), 'the full registry is not the pre-0054 one');
    assert.ok(result.verification.foreignKeys > 0 && Object.keys(result.verification.critical).length > 0);
    assert.equal(result.restoreSeconds, 42); assert.equal(result.observedBackupAgeSeconds, 13 * 60 + 42);
    assert.equal(result.productionRpoRtoApproved, false);
    assert.deepEqual(await readdir(work), [], 'plaintext and ciphertext copies are removed');
    assert.ok(!JSON.stringify(result).includes(identity) && !JSON.stringify(result).includes(dbPassword));
    assert.deepEqual(counters, {fetch: 1, restore: 1});
  });

  await check('a non-empty target is refused before anything is downloaded or restored', async () => {
    const target = await newTarget(); const p = openTarget(target); await migrate(p); await p.end();
    counters.fetch = counters.restore = 0;
    await rejects(() => runRestoreDrill(adapters(), input(target)), 'RESTORE_TARGET_NOT_EMPTY_REJECTED');
    assert.deepEqual(counters, {fetch: 0, restore: 0}); assert.deepEqual(await readdir(work), []);
    const probe = openTarget(target); try { await assert.doesNotReject(() => verifyRestoredDatabase(probe)); await rejects(() => assertEmptyTarget(probe), 'RESTORE_TARGET_NOT_EMPTY_REJECTED'); } finally { await probe.end(); }
  });

  await check('a pre-0054 Production backup restores against its own 53-entry registry; the default, a longer registry and an invalid count are refused', async () => {
    // Emulates a dump taken before 0054–0056: registry holds the first 53 entries and the 0054/0056 tables do not exist.
    const toPre0054 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); await p.query("DELETE FROM foundation_migrations WHERE id IN ('0054','0055','0056','0057','0058','0059','0060','0061','0062','0063')"); await p.query('DROP TABLE coupon_status_events; DROP FUNCTION coupon_is_active(uuid), coupon_booking_count(uuid); DROP TRIGGER store_sales_stop_hold_guard ON inventory_holds; DROP FUNCTION store_sales_stop_hold_guard(); DROP FUNCTION store_sales_stop_set(text[],date,date,boolean,text), store_sales_stopped_days(text[],date,date); DROP TABLE store_sales_stop_history, store_sales_stops; DROP FUNCTION store_sales_stop_guard(); DROP TRIGGER customer_capture_booking ON rental_bookings; DROP FUNCTION customer_capture_booking(), customer_link_legacy(uuid,uuid,text), customer_booking_visible(text,uuid); DROP TABLE rental_terms_reconsents; DROP FUNCTION rental_terms_reconsent_guard(); DROP TABLE staff_order_drafts, customer_link_requests, customer_booking_links, customer_profiles; DROP TRIGGER staff_event_capture ON rental_bookings; DROP FUNCTION staff_event_capture(); DROP TABLE staff_notification_outbox, staff_notification_recipients, staff_event_deferred, staff_booking_events CASCADE; DROP FUNCTION staff_inbox_list(text[],boolean,timestamptz,uuid,integer), staff_inbox_ack(uuid), staff_notification_preference(boolean,text), staff_events_sync(), staff_event_record(uuid,text,text), staff_can_view_store(text,text), staff_booking_events_guard(), staff_notification_claim(uuid), staff_notification_material(uuid,uuid), staff_notification_settle(uuid,uuid,text,text,text), staff_notification_unknown(uuid), staff_notification_reconciled(uuid,text), staff_notification_due(integer), staff_order_contract(uuid); DROP TRIGGER booking_record_terms_acceptance ON rental_bookings; DROP FUNCTION booking_record_terms_acceptance(); DROP TABLE rental_terms_acceptances, rental_terms_bundles'); await p.query('DROP TABLE provisional_capacity_receipts, staff_permission_override_removals, public.ops_refund_effects CASCADE'); };
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(toPre0054), input(target, {expectedMigrations: 53}), fingerprintHost('production.invalid'));
    assert.equal(result.verification.migrations, 53);
    // The drill output is exactly what the restore-evidence finalizer accepts for this object (data class swapped: a SYNTHETIC result is never accepted, the shape and bindings are under test).
    assert.equal(result.verification.registrySha256, expectedPre0054RegistrySha256());
    assert.equal(validateDrillResult({...result, dataClass: 'PRODUCTION'}, {key: KEY, ciphertextBytes: (await lstat(cipherPath)).size, ciphertextSha256: sha(await readFile(cipherPath))}).plaintextSha256, sha(plain));
    assert.throws(() => validateDrillResult(result, {key: KEY, ciphertextBytes: result.ciphertextBytes, ciphertextSha256: result.ciphertextSha256}), /RESTORE_EVIDENCE_NOT_PRODUCTION_DRILL_PASS/);
    assert.throws(() => validateDrillResult({...result, dataClass: 'PRODUCTION'}, {key: KEY, ciphertextBytes: result.ciphertextBytes, ciphertextSha256: sha('another ciphertext')}), /RESTORE_EVIDENCE_CIPHERTEXT_MISMATCH/);
    assert.ok(!('public.provisional_capacity_receipts' in result.verification.critical) && Object.keys(result.verification.critical).length > 0);
    assert.deepEqual(await readdir(work), []);
    const defaultRun = await newTarget();
    await rejects(() => runRestoreDrill(adapters(toPre0054), input(defaultRun), fingerprintHost('production.invalid')), 'RESTORE_MIGRATION_REGISTRY_MISMATCH');
    const longer = await newTarget();
    await rejects(() => runRestoreDrill(adapters(), input(longer, {expectedMigrations: 53}), fingerprintHost('production.invalid')), 'RESTORE_MIGRATION_REGISTRY_MISMATCH');
    const drift = await newTarget();
    await rejects(() => runRestoreDrill(adapters(async p => { await toPre0054(p); await p.query("UPDATE foundation_migrations SET checksum='0'||substr(checksum,2) WHERE id='0053'"); }), input(drift, {expectedMigrations: 53}), fingerprintHost('production.invalid')), 'RESTORE_MIGRATION_REGISTRY_MISMATCH');
    counters.fetch = counters.restore = 0;
    for (const bad of [0, migrationPlan.length + 1, 1.5, -1]) {
      const badTarget = await newTarget();
      await rejects(() => runRestoreDrill(adapters(), input(badTarget, {expectedMigrations: bad}), fingerprintHost('production.invalid')), 'RESTORE_EXPECTED_MIGRATIONS_INVALID');
    }
    assert.deepEqual(counters, {fetch: 0, restore: 0}, 'an invalid count stops before any download or restore');
    const probe = openTarget(await newTarget());
    try { await rejects(() => verifyRestoredDatabase(probe, 0), 'RESTORE_EXPECTED_MIGRATIONS_INVALID'); } finally { await probe.end(); }
    // The pre-0056 verifier refuses this 53-entry result (it is not the database 0056 is installed on).
    assert.throws(() => validatePre0056DrillResult({...result, dataClass: 'PRODUCTION'}, {key: KEY, ciphertextBytes: result.ciphertextBytes, ciphertextSha256: result.ciphertextSha256}), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/);
  });

  await check('a pre-0056 Production backup restores against its 55-entry registry and fingerprints the receipt ledger from the restored rows; the pre-0056 verifier accepts exactly that output', async () => {
    // Emulates a dump taken after 0055 and before 0056: registry holds the first 55 entries and the 0056 tables do not exist.
    const toPre0056 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); await p.query("DELETE FROM foundation_migrations WHERE id IN ('0056','0057','0058','0059','0060','0061','0062','0063')"); await p.query('DROP TABLE coupon_status_events; DROP FUNCTION coupon_is_active(uuid), coupon_booking_count(uuid); DROP TRIGGER store_sales_stop_hold_guard ON inventory_holds; DROP FUNCTION store_sales_stop_hold_guard(); DROP FUNCTION store_sales_stop_set(text[],date,date,boolean,text), store_sales_stopped_days(text[],date,date); DROP TABLE store_sales_stop_history, store_sales_stops; DROP FUNCTION store_sales_stop_guard(); DROP TRIGGER customer_capture_booking ON rental_bookings; DROP FUNCTION customer_capture_booking(), customer_link_legacy(uuid,uuid,text), customer_booking_visible(text,uuid); DROP TABLE rental_terms_reconsents; DROP FUNCTION rental_terms_reconsent_guard(); DROP TABLE staff_order_drafts, customer_link_requests, customer_booking_links, customer_profiles; DROP TRIGGER staff_event_capture ON rental_bookings; DROP FUNCTION staff_event_capture(); DROP TABLE staff_notification_outbox, staff_notification_recipients, staff_event_deferred, staff_booking_events CASCADE; DROP FUNCTION staff_inbox_list(text[],boolean,timestamptz,uuid,integer), staff_inbox_ack(uuid), staff_notification_preference(boolean,text), staff_events_sync(), staff_event_record(uuid,text,text), staff_can_view_store(text,text), staff_booking_events_guard(), staff_notification_claim(uuid), staff_notification_material(uuid,uuid), staff_notification_settle(uuid,uuid,text,text,text), staff_notification_unknown(uuid), staff_notification_reconciled(uuid,text), staff_notification_due(integer), staff_order_contract(uuid); DROP TRIGGER booking_record_terms_acceptance ON rental_bookings; DROP FUNCTION booking_record_terms_acceptance(); DROP TABLE rental_terms_acceptances, rental_terms_bundles'); await p.query('DROP TABLE staff_permission_override_removals, public.ops_refund_effects CASCADE'); };
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(toPre0056), input(target, {expectedMigrations: 55}), fingerprintHost('production.invalid'));
    assert.equal(result.verification.migrations, 55);
    assert.equal(result.verification.registrySha256, expectedPre0056RegistrySha256());
    const probe = openTarget(target);
    try { assert.deepEqual(result.verification.critical[RECEIPT_LEDGER], (await criticalFingerprint(probe, [RECEIPT_LEDGER]))[RECEIPT_LEDGER], 'the receipt ledger entry is the restored table\'s own rows and digest'); } finally { await probe.end(); }
    const expect = {key: KEY, ciphertextBytes: (await lstat(cipherPath)).size, ciphertextSha256: sha(await readFile(cipherPath))};
    assert.equal(validatePre0056DrillResult({...result, dataClass: 'PRODUCTION'}, expect).plaintextSha256, sha(plain));
    assert.throws(() => validatePre0056DrillResult(result, expect), /RESTORE_EVIDENCE_NOT_PRODUCTION_DRILL_PASS/);
    assert.throws(() => validateDrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the frozen pre-0054 finalizer still refuses a 55-entry result');
    assert.deepEqual(await readdir(work), []);
    assert.deepEqual(counters, {fetch: 1, restore: 1});
  });

  await check('PR73-RESTORE-01: a pre-0059 Production backup restores against its 58-entry registry; only the pre-0059 verifier accepts that output (not the 53 or 55 contracts)', async () => {
    // Emulates a dump taken after 0058 and before the staff delta: registry holds the first 58 entries and the 0059-0061 objects do not exist.
    const toPre0059 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); await p.query("DELETE FROM foundation_migrations WHERE id IN ('0059','0060','0061','0062','0063')"); await p.query('DROP TABLE coupon_status_events; DROP FUNCTION coupon_is_active(uuid), coupon_booking_count(uuid); DROP TRIGGER store_sales_stop_hold_guard ON inventory_holds; DROP FUNCTION store_sales_stop_hold_guard(); DROP FUNCTION store_sales_stop_set(text[],date,date,boolean,text), store_sales_stopped_days(text[],date,date); DROP TABLE store_sales_stop_history, store_sales_stops; DROP FUNCTION store_sales_stop_guard(); DROP TRIGGER customer_capture_booking ON rental_bookings; DROP FUNCTION customer_capture_booking(), customer_link_legacy(uuid,uuid,text), customer_booking_visible(text,uuid); DROP TABLE rental_terms_reconsents; DROP FUNCTION rental_terms_reconsent_guard(); DROP TABLE staff_order_drafts, customer_link_requests, customer_booking_links, customer_profiles; DROP TRIGGER staff_event_capture ON rental_bookings; DROP FUNCTION staff_event_capture(); DROP TABLE staff_notification_outbox, staff_notification_recipients, staff_event_deferred, staff_booking_events CASCADE; DROP FUNCTION staff_inbox_list(text[],boolean,timestamptz,uuid,integer), staff_inbox_ack(uuid), staff_notification_preference(boolean,text), staff_events_sync(), staff_event_record(uuid,text,text), staff_can_view_store(text,text), staff_booking_events_guard(), staff_notification_claim(uuid), staff_notification_material(uuid,uuid), staff_notification_settle(uuid,uuid,text,text,text), staff_notification_unknown(uuid), staff_notification_reconciled(uuid,text), staff_notification_due(integer), staff_order_contract(uuid); DROP TRIGGER booking_record_terms_acceptance ON rental_bookings; DROP FUNCTION booking_record_terms_acceptance(); DROP TABLE rental_terms_acceptances, rental_terms_bundles'); };
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(toPre0059), input(target, {expectedMigrations: 58}), fingerprintHost('production.invalid'));
    assert.equal(result.verification.migrations, 58);
    assert.equal(result.verification.registrySha256, expectedPre0059RegistrySha256());
    const expect = {key: KEY, ciphertextBytes: (await lstat(cipherPath)).size, ciphertextSha256: sha(await readFile(cipherPath))};
    assert.equal(validatePre0059DrillResult({...result, dataClass: 'PRODUCTION'}, expect).plaintextSha256, sha(plain));
    assert.throws(() => validatePre0059DrillResult(result, expect), /RESTORE_EVIDENCE_NOT_PRODUCTION_DRILL_PASS/);
    assert.throws(() => validatePre0056DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0056 verifier refuses a 58-entry result');
    assert.throws(() => validateDrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the frozen pre-0054 finalizer refuses a 58-entry result');
    assert.deepEqual(await readdir(work), []);
    assert.deepEqual(counters, {fetch: 1, restore: 1});
  });

  await check('SALES-STOP-RESTORE-01: a pre-0062 Production backup restores against its 61-entry registry; only the pre-0062 verifier accepts that output (not the 53, 55 or 58 contracts)', async () => {
    // Emulates a dump taken after 0061 and before the sales-stop delta: registry holds the first 61 entries and the 0062 objects do not exist.
    const toPre0062 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); await p.query("DELETE FROM foundation_migrations WHERE id IN ('0062','0063')"); await p.query('DROP TABLE coupon_status_events; DROP FUNCTION coupon_is_active(uuid), coupon_booking_count(uuid); DROP TRIGGER store_sales_stop_hold_guard ON inventory_holds; DROP FUNCTION store_sales_stop_hold_guard(); DROP FUNCTION store_sales_stop_set(text[],date,date,boolean,text), store_sales_stopped_days(text[],date,date); DROP TABLE store_sales_stop_history, store_sales_stops; DROP FUNCTION store_sales_stop_guard()'); };
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(toPre0062), input(target, {expectedMigrations: 61}), fingerprintHost('production.invalid'));
    assert.equal(result.verification.migrations, 61);
    assert.equal(result.verification.registrySha256, expectedPre0062RegistrySha256());
    const expect = {key: KEY, ciphertextBytes: (await lstat(cipherPath)).size, ciphertextSha256: sha(await readFile(cipherPath))};
    assert.equal(validatePre0062DrillResult({...result, dataClass: 'PRODUCTION'}, expect).plaintextSha256, sha(plain));
    assert.throws(() => validatePre0062DrillResult(result, expect), /RESTORE_EVIDENCE_NOT_PRODUCTION_DRILL_PASS/);
    assert.throws(() => validatePre0059DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0059 verifier refuses a 61-entry result');
    assert.throws(() => validatePre0056DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0056 verifier refuses a 61-entry result');
    assert.throws(() => validateDrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the frozen pre-0054 finalizer refuses a 61-entry result');
    assert.deepEqual(await readdir(work), []);
    assert.deepEqual(counters, {fetch: 1, restore: 1});
  });

  await check('COUPON-ADMIN-RESTORE-01: a pre-0063 Production backup restores against its 62-entry registry; only the pre-0063 verifier accepts that output (not the 53, 55, 58 or 61 contracts)', async () => {
    // Emulates a dump taken after 0062 and before the coupon admin delta: registry holds the first 62 entries and the 0063 objects do not exist.
    const toPre0063 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); await p.query("DELETE FROM foundation_migrations WHERE id IN ('0063')"); await p.query('DROP TABLE coupon_status_events; DROP FUNCTION coupon_is_active(uuid), coupon_booking_count(uuid)'); };
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(toPre0063), input(target, {expectedMigrations: 62}), fingerprintHost('production.invalid'));
    assert.equal(result.verification.migrations, 62);
    assert.equal(result.verification.registrySha256, expectedPre0063RegistrySha256());
    const expect = {key: KEY, ciphertextBytes: (await lstat(cipherPath)).size, ciphertextSha256: sha(await readFile(cipherPath))};
    assert.equal(validatePre0063DrillResult({...result, dataClass: 'PRODUCTION'}, expect).plaintextSha256, sha(plain));
    assert.throws(() => validatePre0063DrillResult(result, expect), /RESTORE_EVIDENCE_NOT_PRODUCTION_DRILL_PASS/);
    assert.throws(() => validatePre0062DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0062 verifier refuses a 62-entry result');
    assert.throws(() => validatePre0059DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0059 verifier refuses a 62-entry result');
    assert.throws(() => validatePre0056DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0056 verifier refuses a 62-entry result');
    assert.throws(() => validateDrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the frozen pre-0054 finalizer refuses a 62-entry result');
    assert.deepEqual(await readdir(work), []);
    assert.deepEqual(counters, {fetch: 1, restore: 1});
  });

  await check('GROUP-RESTORE-01: a pre-0064 Production backup restores against its 63-entry registry; only the pre-0064 verifier accepts that output (not the 53, 55, 58, 61 or 62 contracts)', async () => {
    // Emulates a dump taken after the coupon admin delta (0063) and before the group order core: the registry holds the first 63 entries and no 0064 object exists.
    const toPre0064 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); };
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const result = await runRestoreDrill(adapters(toPre0064), input(target, {expectedMigrations: 63}), fingerprintHost('production.invalid'));
    assert.equal(result.verification.migrations, 63);
    assert.equal(result.verification.registrySha256, expectedPre0064RegistrySha256());
    const expect = {key: KEY, ciphertextBytes: (await lstat(cipherPath)).size, ciphertextSha256: sha(await readFile(cipherPath))};
    assert.equal(validatePre0064DrillResult({...result, dataClass: 'PRODUCTION'}, expect).plaintextSha256, sha(plain));
    assert.throws(() => validatePre0064DrillResult(result, expect), /RESTORE_EVIDENCE_NOT_PRODUCTION_DRILL_PASS/);
    assert.throws(() => validatePre0063DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0063 verifier refuses a 63-entry result');
    assert.throws(() => validatePre0062DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0062 verifier refuses a 63-entry result');
    assert.throws(() => validatePre0059DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0059 verifier refuses a 63-entry result');
    assert.throws(() => validatePre0056DrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0056 verifier refuses a 63-entry result');
    assert.throws(() => validateDrillResult({...result, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the frozen pre-0054 finalizer refuses a 63-entry result');
    // And the reverse: a pre-0063 (62-entry) drill result cannot satisfy the pre-0064 verifier.
    const toPre0063 = async (p: Pool) => { await rewind0067(p); await rewind0064(p); await p.query("DELETE FROM foundation_migrations WHERE id IN ('0063')"); await p.query('DROP TABLE coupon_status_events; DROP FUNCTION coupon_is_active(uuid), coupon_booking_count(uuid)'); };
    const target62 = await newTarget(); counters.fetch = counters.restore = 0;
    const r62 = await runRestoreDrill(adapters(toPre0063), input(target62, {expectedMigrations: 62}), fingerprintHost('production.invalid'));
    assert.throws(() => validatePre0064DrillResult({...r62, dataClass: 'PRODUCTION'}, expect), /RESTORE_EVIDENCE_MIGRATIONS_MISMATCH/, 'the pre-0064 verifier refuses a 62-entry result');
    assert.deepEqual(await readdir(work), []);
    assert.deepEqual(counters, {fetch: 1, restore: 1});
  });

  await check('migration registry drift after restore is rejected and cleaned up', async () => {
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    await rejects(() => runRestoreDrill(adapters(p => p.query("UPDATE foundation_migrations SET checksum='0'||substr(checksum,2) WHERE id='0001'").then(() => undefined)), input(target)), 'RESTORE_MIGRATION_REGISTRY_MISMATCH');
    assert.deepEqual(counters, {fetch: 1, restore: 1}); assert.deepEqual(await readdir(work), []);
  });

  await check('wrong key stops before restore and leaves no plaintext', async () => {
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    await rejects(() => runRestoreDrill(adapters(), input(target, {identity: otherIdentity})), 'RESTORE_WRONG_KEY_REJECTED');
    assert.deepEqual(counters, {fetch: 1, restore: 0}); assert.deepEqual(await readdir(work), []);
  });

  await check('Production-class drill without custody confirmation never fetches or decrypts; with it, the evidence class is PRODUCTION', async () => {
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    await rejects(() => runRestoreDrill(adapters(), input(target, {dataClass: 'PRODUCTION'})), 'RESTORE_CUSTODY_NOT_CONFIRMED');
    await rejects(() => runRestoreDrill(adapters(), input(target, {dataClass: 'PRODUCTION', custody: {...custody, recipientSha256Prefix: '0'.repeat(12)}})), 'RESTORE_CUSTODY_RECIPIENT_MISMATCH');
    assert.deepEqual(counters, {fetch: 0, restore: 0});
    const result = await runRestoreDrill(adapters(), input(target, {dataClass: 'PRODUCTION', custody}));
    assert.equal(result.dataClass, 'PRODUCTION'); assert.equal(result.productionRpoRtoApproved, false);
  });

  await check('an adapter that misreports the ciphertext size is refused: the recorded size and hash always describe the same bytes', async () => {
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    const lying: DrillAdapters = {...adapters(), fetchCiphertext: async (_key, out) => { await copyFile(cipherPath, out); return {bytes: (await lstat(out)).size + 1}; }};
    await rejects(() => runRestoreDrill(lying, input(target)), 'RESTORE_CIPHERTEXT_INVALID');
    assert.equal(counters.restore, 0); assert.deepEqual(await readdir(work), []);
  });

  await check('invalid backup keys and non-disposable targets are rejected up front', async () => {
    const target = await newTarget(); counters.fetch = counters.restore = 0;
    for (const key of ['hourly/x.age', '../hourly/2026/10/04/2026-10-04T05-17-00-000Z.dump.age', KEY + '/extra', 'weekly/2026/10/04/2026-10-04T05-17-00-000Z.dump.age'])
      await rejects(() => runRestoreDrill(adapters(), input(target, {key})), 'RESTORE_BACKUP_KEY_INVALID');
    await rejects(() => runRestoreDrill(adapters(), input({...target, database: 'neondb'})), 'RESTORE_TARGET_NOT_DISPOSABLE_NAME_REJECTED');
    await rejects(() => runRestoreDrill(adapters(), input(target, {scheduledAt: 'not-a-time'})), 'RESTORE_SCHEDULED_AT_INVALID');
    assert.deepEqual(counters, {fetch: 0, restore: 0});
  });
  failedStage = 'done';
  console.log(`RESTORE_DRILL_SYNTHETIC_PASS ${passed} checks (not a Production restore, RPO or RTO)`);
} catch (error) {
  console.error(`FAIL ${failedStage}: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await db?.stop().catch(() => undefined);
  await rm(root, {recursive: true, force: true});
}
