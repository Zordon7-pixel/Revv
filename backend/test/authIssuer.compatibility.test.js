'use strict';
// Real routers, bcrypt and JWT; only persistence/provider effects are synthetic.
// This is NOT PostgreSQL acceptance. Fail before importing any network provider.
const deny = () => { throw new Error('Issuer compatibility test forbids network'); };
for (const name of ['node:http', 'node:https']) {
  require(name).request = require(name).get = deny;
}
require('node:net').Socket.prototype.connect = deny;
require('node:tls').connect = deny;
require('node:dgram').Socket.prototype.send = deny;
require('node:dns').lookup = require('node:dns').resolve = deny;
global.fetch = deny;
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (/^(dotenv|pg|twilio|nodemailer|openai)(\/|$)/.test(name)) throw Error(`Forbidden dependency: ${name}`);
  return originalLoad.call(this, name, ...args);
};
const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const { randomUUID } = require('node:crypto');
const { Readable, Writable } = require('node:stream');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const secret = 'synthetic-issuer-compatibility-only';
const password = 'synthetic-account-password';
process.env.JWT_SECRET = secret;
const passwordHash = bcrypt.hashSync(password, 10);
const staffRoles = ['owner', 'admin', 'assistant', 'staff', 'employee', 'technician'];
let accounts, shops, revoked, customers, effects, missingCustomerColumn, dbNowUs, sessionReadHook;
let transactions, transactionFailure;
const clockUs = () => dbNowUs ?? String(BigInt(Date.now()) * 1000n);
function cutoffUs(value) {
  if (value == null) return null;
  const match = /^(.*)\.(\d{1,6})Z$/.exec(value);
  return match ? String(BigInt(Date.parse(`${match[1]}Z`)) * 1000n + BigInt(match[2].padEnd(6, '0')))
    : String(BigInt(Date.parse(value)) * 1000n);
}
function mock(relative, exports) {
  const id = require.resolve(relative);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
function account(role, overrides = {}) {
  const row = { id: randomUUID(), shop_id: role === 'superadmin' ? null : 'synthetic-shop',
    name: `Synthetic ${role}`, email: `${randomUUID()}@example.test`, password_hash: passwordHash,
    role, customer_id: null, revoke_all_before: null, ...overrides };
  accounts.set(row.id, row);
  return row;
}
const db = {
  pool: {
    async connect() {
      const events = []; transactions.push(events);
      let state = 'connected', lockedRow, value, pending, released = false;
      return {
        async query(sql, params = []) {
          assert.equal(released, false);
          const query = sql.replace(/\s+/g, ' ').trim();
          if (query === 'BEGIN ISOLATION LEVEL READ COMMITTED') {
            assert.equal(state, 'connected'); assert.deepEqual(params, []);
            events.push('BEGIN'); state = 'begun';
          } else if (query.startsWith('WITH locked AS MATERIALIZED')) {
            assert.equal(state, 'begun');
            assert.equal(query, 'WITH locked AS MATERIALIZED ( SELECT id, revoke_all_before FROM users WHERE id = $1 AND shop_id IS NOT DISTINCT FROM $2 FOR UPDATE ) SELECT to_char( GREATEST(locked.revoke_all_before::timestamptz, clock_timestamp()) AT TIME ZONE \'UTC\', \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS value FROM locked');
            assert.equal(params.length, 2);
            const row = accounts.get(params[0]);
            lockedRow = row && row.shop_id === params[1] ? row : null;
            events.push('LOCK'); state = 'locked';
            if (!lockedRow) return { rows: [], rowCount: 0 };
            const now = BigInt(clockUs()), previous = cutoffUs(lockedRow.revoke_all_before);
            const cutoff = previous !== null && BigInt(previous) > now ? BigInt(previous) : now;
            value = new Date(Number(cutoff / 1000n)).toISOString()
              .replace(/\.\d{3}Z$/, `.${String(cutoff % 1000000n).padStart(6, '0')}Z`);
            return { rows: [{ value }], rowCount: 1 };
          } else if (query.startsWith('UPDATE users SET revoke_all_before')) {
            assert.equal(state, 'locked'); assert.ok(lockedRow);
            assert.equal(query, 'UPDATE users SET revoke_all_before = $1 WHERE id = $2 AND shop_id IS NOT DISTINCT FROM $3');
            assert.deepEqual(params, [value, lockedRow.id, lockedRow.shop_id]);
            assert.match(params[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
            events.push('UPDATE');
            if (transactionFailure === 'UPDATE') throw Error('Synthetic update failure');
            // Model the parameter assigned to the destination, visible only at commit.
            pending = params[0]; state = 'updated';
            return { rows: [], rowCount: 1 };
          } else if (query === 'COMMIT') {
            assert.equal(state, lockedRow ? 'updated' : 'locked'); assert.deepEqual(params, []);
            events.push('COMMIT');
            if (transactionFailure === 'COMMIT') throw Error('Synthetic commit failure');
            if (lockedRow) lockedRow.revoke_all_before = pending;
            state = 'finished';
          } else if (query === 'ROLLBACK') {
            assert.notEqual(state, 'finished'); assert.deepEqual(params, []);
            events.push('ROLLBACK'); pending = undefined; state = 'finished';
          } else throw Error(`Unexpected synthetic transaction query: ${sql}`);
          return { rows: [], rowCount: 0 };
        },
        release(discard) {
          assert.equal(released, false); assert.equal(state, 'finished');
          assert.equal(discard, undefined);
          released = true; events.push('RELEASE');
        },
      };
    },
  },
  async dbAll(sql, params = []) {
    assert.equal(sql, 'SELECT id::text AS id, is_internal_test_shop FROM shops WHERE id::text = $1');
    const row = shops.get(params[0]);
    return row ? [{ id: row.id, is_internal_test_shop: row.is_internal_test_shop }] : [];
  },
  async dbGet(sql, params = []) {
    if (/FROM users/.test(sql)) {
      if (missingCustomerColumn && !sql.includes('to_jsonb(') && /\bcustomer_id\b/.test(sql)) {
        throw Object.assign(Error('column "customer_id" does not exist'), { code: '42703' });
      }
      if (/LOWER\(email\)/.test(sql)) return [...accounts.values()].find(u => u.email.toLowerCase() === params[0]) || null;
      if (/u.email = \$1/.test(sql)) return { ...[...accounts.values()].find(u => u.email === params[0]) };
      if (/WHERE u.shop_id = \$1/.test(sql)) return [...accounts.values()].find(u => u.shop_id === params[0] && u.role === 'owner') || null;
      if (/WHERE (?:u\.)?id = \$1/.test(sql)) {
        const row = accounts.get(params[0]);
        if (!row) return null;
        const result = { ...row, cutoff_us: cutoffUs(row.revoke_all_before), now_us: clockUs() };
        if (/AS now_us/.test(sql) && sessionReadHook) await sessionReadHook(row, result);
        return result;
      }
    }
    if (/FROM revoked_tokens/.test(sql)) return revoked.has(params[0]) ? { id: 'synthetic-revocation' } : null;
    if (/FROM shops WHERE id = \$1/.test(sql)) return shops.get(params[0]) || null;
    if (/FROM customers WHERE id = \$1 AND shop_id = \$2/.test(sql)) {
      const row = customers.get(params[0]); return row?.shop_id === params[1] ? row : null;
    }
    throw Error(`Unexpected synthetic dbGet: ${sql}`);
  },
  async dbRun(sql, params = []) {
    if (/INSERT INTO shops/.test(sql)) shops.set(params[0], { id: params[0], name: params[1], public_intake_slug: params[2], onboarded: false, is_internal_test_shop: false });
    else if (/INSERT INTO users/.test(sql)) {
      const [id, shop_id, name, email, password_hash, role] = params;
      accounts.set(id, { id, shop_id, name, email, password_hash, role, customer_id: null, revoke_all_before: null });
    } else if (/INSERT INTO revoked_tokens/.test(sql)) revoked.add(params[1]);
    else if (/INSERT INTO audit_log/.test(sql)) effects.audit++;
    else throw Error(`Unexpected synthetic dbRun: ${sql}`);
    return { rowCount: 1 };
  },
};
mock('../src/db', db);
mock('../src/services/mailer', { sendMail: async () => { effects.mail++; throw Error('No mail expected'); } });
mock('../src/utils/discord', { sendDiscordEmbed: async () => { effects.discord++; } });
const auth = require('../src/middleware/auth');
const app = express(); app.use(express.json());
app.use('/api/auth', require('../src/routes/auth'));
app.use('/api/superadmin', require('../src/routes/superadmin'));
// Matched Express portal probe exercises the exact customer exception, without provider imports.
const portal = express.Router();
portal.get('/shop', auth, (req, res) => res.json({ user: req.user }));
app.use('/api/portal', portal);
const staff = express.Router();
staff.get('/session', auth, (req, res) => res.json({ user: req.user }));
app.use('/api/issuer-probe', staff);
function request(method, url, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const req = Readable.from(data.length ? [data] : []);
    req.method = method; req.url = url;
    req.headers = { host: '127.0.0.1', 'content-type': 'application/json', 'content-length': String(data.length),
      ...(token ? { authorization: `Bearer ${token}` } : {}) };
    req.socket = req.connection = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = new Writable({ write(chunk, _encoding, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
    res.statusCode = 200; res.headers = {};
    res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
    res.getHeader = name => res.headers[name.toLowerCase()];
    res.removeHeader = name => { delete res.headers[name.toLowerCase()]; };
    res.end = chunk => { if (chunk) chunks.push(Buffer.from(chunk)); Writable.prototype.end.call(res); };
    res.on('error', reject);
    res.on('finish', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    app.handle(req, res, reject);
  });
}
async function login(row) {
  const result = await request('POST', '/api/auth/login', { email: row.email, password });
  assert.equal(result.status, 200);
  const claims = jwt.verify(result.body.token, secret);
  assert.equal(claims.id, row.id); assert.equal(claims.role, row.role.toLowerCase()); assert.equal(claims.shop_id, row.shop_id);
  assert.match(claims.jti, /^[a-f0-9-]{36}$/);
  assert.equal(claims.exp - claims.iat, 7 * 24 * 3600);
  assert.match(claims.issued_at_us, /^[1-9][0-9]+$/);
  assert.equal(BigInt(claims.issued_at_us) / 1000000n, BigInt(claims.iat));
  return result.body.token;
}
async function support(target, actor) {
  const token = await login(actor);
  const issued = await request('POST', '/api/superadmin/impersonate', { user_id: target.id }, token);
  assert.equal(issued.status, 200);
  const claims = jwt.verify(issued.body.token, secret);
  assert.equal(claims.support_impersonation, true); assert.equal(claims.impersonated_by, actor.id);
  assert.equal(claims.id, target.id); assert.equal(claims.exp - claims.iat, 604800);
  return issued.body.token;
}
beforeEach(() => {
  accounts = new Map(); revoked = new Set(); customers = new Map();
  shops = new Map([['synthetic-shop', { id: 'synthetic-shop', name: 'Synthetic shop', is_internal_test_shop: false }]]);
  effects = { mail: 0, discord: 0, audit: 0 }; missingCustomerColumn = false; dbNowUs = null; sessionReadHook = null;
  transactions = []; transactionFailure = null;
});
for (const role of [...staffRoles, 'superadmin']) {
  test(`real bcrypt login for ${role} produces an accepted mounted session`, async () => {
    const row = account(role);
    const token = await login(row);
    const result = await request('GET', '/api/auth/me', undefined, token);
    assert.equal(result.status, 200); assert.equal(result.body.user.id, row.id);
    assert.equal((await request('POST', '/api/auth/login', { email: row.email, password: 'wrong-password' })).status, 401);
  });
}
test('real shop registration persists a bcrypt account and both registration and subsequent login tokens work', async () => {
  const result = await request('POST', '/api/auth/shop-register', { name: 'Synthetic Owner', email: ' NEW@example.test ', password, shop_name: 'Synthetic new shop' });
  assert.equal(result.status, 201);
  const row = accounts.get(result.body.user.id);
  assert.equal(row.email, 'new@example.test'); assert.notEqual(row.password_hash, password);
  assert.equal(await bcrypt.compare(password, row.password_hash), true);
  assert.equal((await request('GET', '/api/auth/me', undefined, result.body.token)).status, 200);
  assert.equal((await request('GET', '/api/auth/me', undefined, await login(row))).status, 200);
  assert.equal(effects.discord, 1); assert.equal(effects.mail, 0);
});
for (const role of [...staffRoles, 'customer']) {
  test(`real support issuer preserves ${role} target bindings through mounted auth`, async () => {
    const target = account(role, { customer_id: role === 'customer' ? randomUUID() : null });
    if (target.customer_id) customers.set(target.customer_id, { id: target.customer_id, shop_id: target.shop_id });
    const token = await support(target, account('superadmin'));
    const result = await request('GET', role === 'customer' ? '/api/portal/shop' : '/api/issuer-probe/session', undefined, token);
    assert.equal(result.status, 200); assert.equal(result.body.user.id, target.id);
    assert.equal(result.body.user.role, role); assert.equal(result.body.user.customer_id, target.customer_id);
    assert.equal(Object.hasOwn(result.body.user, 'password_hash'), false); assert.equal(effects.audit, 1);
    if (role === 'customer') assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 403);
  });
}
test('shop-selected support issuer accepts a target with an existing customer binding', async () => {
  const target = account('owner', { customer_id: randomUUID() });
  const issued = await request('POST', '/api/superadmin/impersonate', { shop_id: target.shop_id }, await login(account('superadmin')));
  assert.equal(issued.status, 200);
  const result = await request('GET', '/api/issuer-probe/session', undefined, issued.body.token);
  assert.equal(result.status, 200); assert.equal(result.body.user.customer_id, target.customer_id);
  assert.equal((await request('GET', '/api/auth/me', undefined, await login(target))).status, 200);
});
for (const missing of ['jti', 'exp', 'both']) {
  test(`legacy token missing ${missing} requires relogin; real issuer replacement works`, async () => {
    const row = account('owner'); const issued = await login(row);
    const claims = jwt.verify(issued, secret);
    if (missing !== 'exp') delete claims.jti;
    if (missing !== 'jti') delete claims.exp;
    const legacy = jwt.sign(claims, secret);
    assert.equal((await request('GET', '/api/auth/me', undefined, legacy)).status, 401);
    const replacement = await login(row);
    assert.notEqual(jwt.decode(replacement).jti, jwt.decode(issued).jti);
    assert.equal((await request('GET', '/api/auth/me', undefined, replacement)).status, 200);
  });
}
test('issued sessions reject stale role, stale tenant, deleted account and individual revocation', async () => {
  const row = account('owner'); const token = await login(row);
  row.role = 'staff'; assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
  row.role = 'owner'; row.shop_id = 'other-shop'; assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
  row.shop_id = 'synthetic-shop'; accounts.delete(row.id); assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
  accounts.set(row.id, row);
  assert.equal((await request('POST', '/api/auth/logout', {}, token)).status, 200);
  assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
  assert.equal((await request('GET', '/api/auth/me', undefined, await login(row))).status, 200);
});
test('support session rejects deleted/demoted/revoked sponsoring account', async () => {
  const target = account('owner'), actor = account('superadmin'); const token = await support(target, actor);
  accounts.delete(actor.id); assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
  accounts.set(actor.id, actor); actor.role = 'staff'; assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
  actor.role = 'superadmin'; actor.revoke_all_before = new Date().toISOString();
  assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 401);
});
test('real login issued after logout-all in the same second must be usable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-13T12:00:00.100Z') });
  const row = account('owner'), old = await login(row);
  t.mock.timers.setTime(Date.parse('2026-11-13T12:00:00.200Z'));
  assert.equal((await request('POST', '/api/auth/logout-all', {}, old)).status, 200);
  const oldStatus = (await request('GET', '/api/auth/me', undefined, old)).status;
  t.mock.timers.setTime(Date.parse('2026-11-13T12:00:00.900Z'));
  const fresh = await login(row);
  const freshStatus = (await request('GET', '/api/auth/me', undefined, fresh)).status;
  t.diagnostic(JSON.stringify({ oldStatus, freshStatus, cutoff: row.revoke_all_before, issuedAt: jwt.decode(fresh).iat }));
  assert.equal(oldStatus, 401);
  assert.equal(freshStatus, 200,
    'Fresh real login is incorrectly rejected by cutoff-second comparison');
});
test('real login in the next second after logout-all works', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-13T12:00:00.100Z') });
  const row = account('owner'), old = await login(row);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, old)).status, 200);
  t.mock.timers.setTime(Date.parse('2026-11-13T12:00:01.000Z'));
  assert.equal((await request('GET', '/api/auth/me', undefined, await login(row))).status, 200);
});
test('upgrade risk: real login on a legacy users table without customer_id must yield a usable session', async () => {
  // Models PostgreSQL 42703 for the absent column; does NOT execute migrations or claim real PG proof.
  const row = account('owner'); delete row.customer_id; missingCustomerColumn = true;
  const token = await login(row); // SELECT u.* succeeds and issues a token on this schema.
  assert.equal((await request('GET', '/api/issuer-probe/session', undefined, token)).status, 200,
    'Login issued a token, but central auth explicitly selects a missing upgrade column');
});

for (const role of ['OWNER', 'Admin']) {
  test(`legacy stored role ${role}: real login output must remain usable`, async () => {
    // users.role is unconstrained TEXT; base role guards normalize these spellings.
    // Keep the successful issuer contract visible instead of repinning it to a denial.
    const row = account(role);
    const token = await login(row);
    assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 200);
  });
}
test('real support token issued after target logout-all in the same second must be usable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-13T12:00:00.100Z') });
  const target = account('owner');
  const old = await login(target);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, old)).status, 200);
  const oldStatus = (await request('GET', '/api/auth/me', undefined, old)).status;
  t.mock.timers.setTime(Date.parse('2026-11-13T12:00:00.900Z'));
  const token = await support(target, account('superadmin'));
  const supportStatus = (await request('GET', '/api/auth/me', undefined, token)).status;
  t.diagnostic(JSON.stringify({ oldStatus, supportStatus, cutoff: target.revoke_all_before, issuedAt: jwt.decode(token).iat }));
  assert.equal(oldStatus, 401);
  assert.equal(supportStatus, 200);
});

test('nullable shop foreign key: real login must not issue an unusable staff session', async () => {
  // users.shop_id permits NULL and ON DELETE SET NULL; no production account is inspected.
  const row = account('owner', { shop_id: null });
  const token = await login(row);
  assert.equal((await request('GET', '/api/auth/me', undefined, token)).status, 200);
});

function signAltered(token, change) {
  const claims = jwt.decode(token); change(claims);
  return jwt.sign(claims, secret, { algorithm: 'HS256' });
}
const session = token => request('GET', '/api/auth/me', undefined, token);
function microClock(t, fraction = 100001n) {
  const second = Math.floor(Date.now() / 1000);
  t.mock.timers.enable({ apis: ['Date'], now: second * 1000 });
  dbNowUs = String(BigInt(second) * 1000000n + fraction);
  return BigInt(second) * 1000000n;
}
test('microsecond before/equal/after cutoff uses actual mounted login and logout-all', async t => {
  const base = microClock(t), row = account('owner');
  const before = await login(row);
  dbNowUs = String(base + 100002n);
  const equal = await login(row);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, before)).status, 200);
  assert.equal(cutoffUs(row.revoke_all_before), dbNowUs);
  assert.deepEqual(transactions, [['BEGIN', 'LOCK', 'UPDATE', 'COMMIT', 'RELEASE']]);
  dbNowUs = String(base + 100003n);
  const after = await login(row);
  assert.equal(jwt.decode(before).iat, jwt.decode(after).iat);
  assert.deepEqual(await Promise.all([before, equal, after].map(async token => (await session(token)).status)), [401, 401, 200]);
  const legacy = signAltered(after, c => { delete c.issued_at_us; });
  assert.equal((await session(legacy)).status, 401, 'legacy overlap must explicitly require relogin');
  dbNowUs = String(base + 1000000n); t.mock.timers.setTime(Number(base / 1000n) + 1000);
  const next = await login(row);
  assert.equal((await session(signAltered(next, c => { delete c.issued_at_us; }))).status, 200);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, next)).status, 200);
  assert.equal((await session(after)).status, 401);
  assert.equal((await session(next)).status, 401);
});
for (const failure of ['UPDATE', 'COMMIT']) {
  test(`logout-all ${failure} failure rolls back without revoking the mounted session`, async t => {
    const base = microClock(t), row = account('owner');
    row.revoke_all_before = new Date(Number(base / 1000n)).toISOString().replace('.000Z', '.100000Z');
    const token = await login(row), before = row.revoke_all_before;
    dbNowUs = String(base + 100002n); transactionFailure = failure;
    const result = await request('POST', '/api/auth/logout-all', {}, token);
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: 'Logout failed' });
    assert.deepEqual(transactions, [[...['BEGIN', 'LOCK', 'UPDATE'],
      ...(failure === 'COMMIT' ? ['COMMIT'] : []), 'ROLLBACK', 'RELEASE']]);
    assert.equal(row.revoke_all_before, before);
    assert.equal((await session(token)).status, 200);
    assert.deepEqual(effects, { mail: 0, discord: 0, audit: 0 });
    transactionFailure = null;
    assert.equal((await request('POST', '/api/auth/logout-all', {}, token)).status, 200);
    assert.deepEqual(transactions[1], ['BEGIN', 'LOCK', 'UPDATE', 'COMMIT', 'RELEASE']);
    assert.equal(cutoffUs(row.revoke_all_before), dbNowUs);
    assert.equal((await session(token)).status, 401);
  });
}
test('equal clock retries real samples boundedly and never manufactures future issuance', async t => {
  const base = microClock(t), row = account('owner');
  row.revoke_all_before = new Date(Number(base / 1000n)).toISOString().replace('.000Z', '.100001Z');
  let reads = 0;
  sessionReadHook = (_row, result) => {
    reads++;
    if (reads === 3) { dbNowUs = String(base + 100002n); result.now_us = dbNowUs; }
  };
  const issued = await login(row);
  assert.equal(reads, 3); assert.equal(jwt.decode(issued).issued_at_us, dbNowUs);
  assert.equal((await session(issued)).status, 200);
  row.revoke_all_before = row.revoke_all_before.replace('100001', '100002');
  reads = 0; sessionReadHook = () => { reads++; };
  assert.equal((await request('POST', '/api/auth/login', { email: row.email, password })).status, 500);
  assert.equal(reads, 4, 'four clock reads, no sleep/epsilon/unbounded loop');
});
for (const marker of [null, 123, 1.2, {}, [], '', 'NaN', 'Infinity', '-1', '0', '01', '1e15', '100.0', ' 100', '253402300800000000']) {
  test(`malformed signed issuance marker ${JSON.stringify(marker)} is denied`, async () => {
    const token = await login(account('owner'));
    assert.equal((await session(signAltered(token, c => { c.issued_at_us = marker; }))).status, 401);
  });
}
test('forged, future, inconsistent, expired claims denied; request time claims ignored', async t => {
  const base = microClock(t), row = account('owner');
  const response = await request('POST', '/api/auth/login', { email: row.email, password,
    issued_at_us: String(base + 999999n), iat: 1, exp: 999999999999, jti: 'injected' });
  assert.equal(response.status, 200);
  const token = response.body.token, claims = jwt.decode(token);
  assert.equal(claims.issued_at_us, dbNowUs); assert.notEqual(claims.jti, 'injected');
  for (const change of [c => { c.issued_at_us = String(base + 100002n); },
    c => { c.iat--; }, c => { c.iat++; }, c => { c.exp = c.iat - 1; },
    c => { c.exp = c.iat; }, c => { c.exp = 1; }]) {
    assert.equal((await session(signAltered(token, change))).status, 401);
  }
  assert.equal((await session(jwt.sign(claims, 'wrong-secret'))).status, 401);
  assert.equal((await session(jwt.sign(claims, secret, { algorithm: 'HS384' }))).status, 401);
  assert.equal((await session(signAltered(token, c => { delete c.issued_at_us; }))).status, 200, 'safe legacy without cutoff');
});
test('old/fresh support actor and target cutoffs plus actor jti are independently enforced', async t => {
  const base = microClock(t), actor = account('superadmin'), target = account('owner');
  const oldActor = await login(actor), oldTarget = await login(target);
  const issue = actorToken => request('POST', '/api/superadmin/impersonate', { user_id: target.id }, actorToken);
  const oldSupport = (await issue(oldActor)).body.token;
  dbNowUs = String(base + 200001n);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, oldActor)).status, 200);
  assert.equal((await issue(oldActor)).status, 401);
  assert.equal((await session(oldSupport)).status, 401);
  assert.equal((await session(oldTarget)).status, 200);
  dbNowUs = String(base + 200002n);
  const freshActor = await login(actor), freshSupport = (await issue(freshActor)).body.token;
  assert.equal((await session(freshSupport)).status, 200);
  dbNowUs = String(base + 200003n);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, oldTarget)).status, 200);
  assert.equal((await session(freshSupport)).status, 401);
  assert.equal((await session(freshActor)).status, 200);
  dbNowUs = String(base + 200004n);
  const latest = (await issue(freshActor)).body.token;
  assert.equal((await session(latest)).status, 200);
  assert.equal((await request('POST', '/api/auth/logout', {}, freshActor)).status, 200);
  assert.equal((await issue(freshActor)).status, 401);
  assert.equal((await session(latest)).status, 401);
});
test('controlled logout overlapping support issuance cannot revive a revoked actor', async t => {
  const base = microClock(t), actor = account('superadmin'), target = account('owner');
  const actorToken = await login(actor);
  let release, reached;
  const blocked = new Promise(resolve => { reached = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  sessionReadHook = async row => {
    if (row.id === target.id) { sessionReadHook = null; reached(); await resumed; }
  };
  const issuance = request('POST', '/api/superadmin/impersonate', { user_id: target.id }, actorToken);
  await blocked;
  dbNowUs = String(base + 100002n);
  assert.equal((await request('POST', '/api/auth/logout-all', {}, actorToken)).status, 200);
  dbNowUs = String(base + 100003n); release();
  const issued = await issuance;
  assert.equal(issued.status, 200, 'in-flight response may complete but credential cannot survive revocation');
  assert.equal((await session(issued.body.token)).status, 401);
});
for (const role of ['OWNER', 'Admin', 'ASSISTANT', 'TECHNICIAN']) {
  test(`null-shop ${role} only exact recovery endpoints; tenant mutation denied`, async () => {
    const row = account(role, { shop_id: null }), token = await login(row);
    assert.equal((await session(token)).body.user.role, role.toLowerCase());
    for (const [method, path] of [['HEAD', '/api/auth/me'], ['GET', '/api/auth/ME'], ['GET', '/api/auth/me/'],
      ['GET', '/api/issuer-probe/session'], ['PUT', '/api/auth/onboarding']]) {
      assert.equal((await request(method, path, {}, token)).status, 403);
    }
    assert.equal((await request('POST', '/api/auth/logout', {}, token)).status, 200);
    assert.equal((await request('POST', '/api/auth/logout-all', {}, await login(row))).status, 200);
    assert.equal(effects.mail, 0); assert.equal(effects.audit, 0);
  });
}
for (const role of ['unknown', ' owner', 'constructor', '__proto__']) test(`unsupported issuer role ${role} denied`, async () => {
  const row = account(role);
  assert.equal((await request('POST', '/api/auth/login', { email: row.email, password })).status, 403);
  assert.equal((await request('POST', '/api/superadmin/impersonate', { user_id: row.id }, await login(account('superadmin')))).status, 403);
  assert.equal(effects.audit, 0);
});

test('signed support actor descriptor rejects malformed, inconsistent and missing lineage', async () => {
  const actor = account('superadmin'), target = account('owner'), token = await support(target, actor);
  for (const change of [
    c => { delete c.support_actor; }, c => { c.support_actor = null; },
    c => { c.support_actor.jti = ''; }, c => { c.support_actor.issued_at_us = 'NaN'; },
    c => { c.support_actor.iat--; }, c => { c.support_actor.exp = c.support_actor.iat; },
    c => { c.support_actor.extra = true; },
    c => { c.support_actor.issued_at_us = String(BigInt(c.issued_at_us) + 1n); },
  ]) assert.equal((await session(signAltered(token, change))).status, 401);
});
test('missing optional customer binding remains closed for actual customer support issuer', async () => {
  const target = account('customer'); delete target.customer_id; missingCustomerColumn = true;
  const token = await support(target, account('superadmin'));
  assert.equal((await request('GET', '/api/portal/shop', undefined, token)).status, 401);
});
test('real support issuer normalizes known target case without changing financial role', async () => {
  for (const role of ['OWNER', 'Admin', 'ASSISTANT']) {
    const target = account(role), token = await support(target, account('SUPERADMIN'));
    assert.equal(jwt.decode(token).role, role.toLowerCase());
    assert.equal((await session(token)).status, 200);
  }
});
for (const policy of ['flagged', 'missing']) test(`shop-linked support issuer refuses ${policy} persisted policy`, async () => {
  const actor = account('SUPERADMIN'), target = account('owner');
  const token = await login(actor);
  if (policy === 'flagged') shops.get(actor.shop_id).is_internal_test_shop = true;
  else shops.delete(actor.shop_id);
  const result = await request('POST', '/api/superadmin/impersonate', { user_id: target.id }, token);
  assert.equal(result.status, policy === 'flagged' ? 409 : 503);
  assert.equal(result.body.error, policy === 'flagged' ? 'INTERNAL_TEST_SHOP' : 'SHOP_POLICY_UNAVAILABLE');
  assert.equal(result.body.token, undefined);
  assert.deepEqual(effects, { mail: 0, discord: 0, audit: 0 });
});
