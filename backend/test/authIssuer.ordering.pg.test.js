'use strict';
// Real local PostgreSQL only. Imports the owned diagnostic's isolated schema/startup
// harness, not its test registration. No application clock override or sleeps.
const assert = require('node:assert/strict');
const test = require('node:test');
const pg = require('pg');
const jwt = require('jsonwebtoken');
const { config, withSchema, containNetwork } = require('./authIssuer.pgCompatibility.test');
const secret = 'synthetic-pg-issuer-key-only';
function alter(token, change) {
  const claims = jwt.decode(token); change(claims);
  return jwt.sign(claims, secret, { algorithm: 'HS256' });
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Error(`Timed out: ${label}`)), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
// Fixture cutoffs use exact integer seconds + microsecond remainder; no JS Date.
async function cutoff(h, id, value) {
  await h.pool.query(`UPDATE users SET revoke_all_before = to_char(
    (to_timestamp(($2::bigint / 1000000)::double precision)
      + ($2::bigint % 1000000) * interval '1 microsecond') AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') WHERE id = $1`, [id, String(value)]);
}
async function readCutoff(h, id) {
  return BigInt((await h.pool.query(`SELECT
    (EXTRACT(EPOCH FROM revoke_all_before::timestamptz) * 1000000)::bigint::text AS us
    FROM users WHERE id = $1`, [id])).rows[0].us);
}

test('real PG precise issuer ordering and controlled overlapping revocations', { timeout: 120000 }, async t => {
  containNetwork(t);
  const cfg = { ...config(), max: 6 };
  const admin = new pg.Pool({ ...cfg, max: 1, options: '-c search_path=pg_catalog' });
  try {
    // EPERM/connect failure is terminal before any schema creation; never retry/bypass.
    const { rows: [identity] } = await admin.query(`SELECT current_database() AS db,
      host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS role,
      current_setting('search_path') AS path`);
    assert.deepEqual(identity, { db: 'revv_public_intake_test', host: '127.0.0.1',
      port: 55459, role: 'revv_panel', path: 'pg_catalog' });
    await withSchema(t, cfg, admin,
      { name: 'fresh UUID', shopType: 'uuid', existing: false, missingCustomer: false }, async h => {
        await t.test('actual registration/login/support markers distinguish before, equal and after stored microsecond cutoff', async () => {
          const registered = await h.register(), actor = await h.actor();
          const tokens = [registered.token, await h.login(registered.row), await h.support(registered.row, actor)];
          for (const token of tokens) {
            const claims = h.claims(token), issued = BigInt(claims.issued_at_us);
            assert.equal(issued / 1000000n, BigInt(claims.iat));
            for (const [offset, status] of [[1n, 401], [0n, 401], [-1n, 200]]) {
              await cutoff(h, registered.row.id, issued + offset);
              assert.equal(await readCutoff(h, registered.row.id), issued + offset, 'PG retained exact cutoff precision');
              assert.equal((await h.session(token)).status, status);
            }
          }
          // Legacy cutoff-second overlap closes; following-second legacy remains safe.
          const latest = tokens[2], issued = BigInt(h.claims(latest).issued_at_us);
          const legacy = alter(latest, c => { delete c.issued_at_us; delete c.support_actor; });
          await cutoff(h, registered.row.id, issued);
          assert.equal((await h.session(legacy)).status, 401);
          await cutoff(h, registered.row.id, BigInt(h.claims(latest).iat) * 1000000n - 1n);
          assert.equal((await h.session(legacy)).status, 200);
          const followingSecond = await h.login(registered.row);
          assert.ok(BigInt(h.claims(followingSecond).iat) > (await readCutoff(h, registered.row.id)) / 1000000n);
          assert.equal((await h.session(followingSecond)).status, 200);
          assert.equal((await h.session(await h.support(registered.row, actor))).status, 200);
        });
        await t.test('real logout-all repeated: stale sessions fail and immediate later login/support work in SAME second', async c => {
          const { row } = await h.register(), actor = await h.actor();
          let sameSecond = false, previousCutoff = 0n;
          for (let attempt = 0; attempt < 6; attempt++) {
            const old = await h.login(row), oldSupport = await h.support(row, actor);
            assert.equal((await h.request('POST', '/api/auth/logout-all', {}, old)).status, 200);
            const stored = await readCutoff(h, row.id);
            assert.ok(stored >= previousCutoff); previousCutoff = stored;
            const fresh = await h.login(row), freshSupport = await h.support(row, actor);
            assert.ok(BigInt(h.claims(fresh).issued_at_us) > stored);
            assert.ok(BigInt(h.claims(freshSupport).issued_at_us) > stored);
            assert.deepEqual(await Promise.all([old, oldSupport, fresh, freshSupport].map(async token => (await h.session(token)).status)), [401, 401, 200, 200]);
            c.diagnostic(JSON.stringify({ cutoff_us: String(stored), old: h.claims(old).issued_at_us,
              fresh: h.claims(fresh).issued_at_us, support: h.claims(freshSupport).issued_at_us }));
            sameSecond ||= h.claims(old).iat === h.claims(freshSupport).iat;
            if (sameSecond && attempt >= 1) break;
          }
          assert.equal(sameSecond, true, 'same-second acceptance must actually be observed');
        });
        await t.test('real PG rejects malformed/future/inconsistent/forged/expired claims and individual revocation', async () => {
          const { row, token } = await h.register();
          for (const value of [null, 1, {}, [], '', 'NaN', 'Infinity', '01', '-1', '1.0', '1e15', '253402300800000000']) {
            assert.equal((await h.session(alter(token, c => { c.issued_at_us = value; }))).status, 401);
          }
          const future = alter(token, c => { c.iat += 3600; c.issued_at_us = String(BigInt(c.issued_at_us) + 3600000000n); });
          assert.equal((await h.session(future)).status, 401);
          for (const change of [c => { c.iat--; }, c => { c.exp = c.iat - 1; }, c => { delete c.jti; },
            c => { c.role = 'unknown'; }, c => { c.issued_at_us = String(BigInt(c.issued_at_us) - 1000000n); }]) {
            assert.equal((await h.session(alter(token, change))).status, 401);
          }
          assert.equal((await h.session(jwt.sign(h.claims(token), 'wrong-key'))).status, 401);
          assert.equal((await h.session(jwt.sign(h.claims(token), secret, { algorithm: 'HS384' }))).status, 401);
          assert.equal((await h.request('POST', '/api/auth/logout', {}, token)).status, 200);
          assert.equal((await h.session(token)).status, 401);
          assert.equal((await h.session(await h.login(row))).status, 200);
        });
        await t.test('support actor old/fresh and target cutoff/jti bindings remain independent', async () => {
          const { row, token } = await h.register(), actor = await h.actor();
          const oldSupport = await h.support(row, actor);
          assert.equal((await h.request('POST', '/api/auth/logout-all', {}, actor.token)).status, 200);
          assert.equal((await h.request('POST', '/api/superadmin/impersonate', { user_id: row.id }, actor.token)).status, 401);
          assert.equal((await h.session(oldSupport)).status, 401);
          assert.equal((await h.session(token)).status, 200);
          actor.token = await h.login(actor.row);
          const freshSupport = await h.support(row, actor);
          assert.equal((await h.session(freshSupport)).status, 200);
          assert.equal((await h.request('POST', '/api/auth/logout-all', {}, token)).status, 200);
          assert.equal((await h.session(freshSupport)).status, 401);
          assert.equal((await h.session(actor.token)).status, 200);
          const latest = await h.support(row, actor);
          assert.equal((await h.session(latest)).status, 200);
          assert.equal((await h.request('POST', '/api/auth/logout', {}, actor.token)).status, 200);
          assert.equal((await h.session(latest)).status, 401);
          assert.equal((await h.request('POST', '/api/superadmin/impersonate', { user_id: row.id }, actor.token)).status, 401);
        });
        await t.test('controlled two overlapping logout-all requests lock before clock sampling and never lower cutoff', { timeout: 15000 }, async c => {
          const { row, token } = await h.register();
          const blocker = await h.pool.connect();
          let first, second;
          try {
            await blocker.query('BEGIN');
            await blocker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [row.id]);
            const waiting = deferred(); let updates = 0;
            h.controls.observe = sql => {
              if (sql.includes('WITH locked AS MATERIALIZED')) { updates++; if (updates === 2) waiting.resolve(); }
            };
            first = h.request('POST', '/api/auth/logout-all', {}, token);
            second = h.request('POST', '/api/auth/logout-all', {}, token);
            await bounded(waiting.promise, 'both logout statements reach PG'); // Barrier, not sleep ordering.
            const during = await h.login(row);
            assert.equal((await h.session(during)).status, 200);
            const beforeRelease = BigInt((await h.pool.query(`SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint::text AS us`)).rows[0].us);
            await blocker.query('COMMIT');
            const results = await Promise.all([first, second]);
            assert.deepEqual(results.map(r => r.status), [200, 200]);
            const stored = await readCutoff(h, row.id);
            assert.ok(stored >= beforeRelease, 'cutoff clock sampled after lock acquired');
            assert.equal((await h.session(during)).status, 401);
            const after = await h.login(row);
            assert.equal((await h.session(after)).status, 200);
            assert.equal((await h.request('POST', '/api/auth/logout-all', {}, after)).status, 200);
            assert.ok(await readCutoff(h, row.id) >= stored);
            c.diagnostic(`CONCURRENT_LOGOUT ${JSON.stringify({ updates, beforeRelease: String(beforeRelease), cutoff: String(stored) })}`);
          } finally {
            h.controls.observe = null;
            await blocker.query('ROLLBACK'); blocker.release();
            await Promise.allSettled([first, second].filter(Boolean));
          }
        });
        await t.test('actual database account demotion, tenant change and deletion revoke issued sessions', async () => {
          const { row, token } = await h.register();
          await h.pool.query("UPDATE users SET role = 'staff' WHERE id = $1", [row.id]);
          assert.equal((await h.session(token)).status, 401);
          await h.pool.query("UPDATE users SET role = 'owner', shop_id = NULL WHERE id = $1", [row.id]);
          assert.equal((await h.session(token)).status, 401);
          const nullShop = await h.login(row);
          assert.equal((await h.request('GET', '/api/auth/me', undefined, nullShop)).status, 200);
          assert.equal((await h.session(nullShop)).status, 403);
          await h.pool.query('DELETE FROM users WHERE id = $1', [row.id]);
          assert.equal((await h.request('GET', '/api/auth/me', undefined, nullShop)).status, 401);
        });
      });
  } finally { await admin.end(); }
});
