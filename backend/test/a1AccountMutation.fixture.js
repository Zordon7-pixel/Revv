'use strict';
// A1-only harness: real TCP HTTP, actual routers/auth/db helpers and owned PG.
// Hermes must provision dependencies, this dedicated DB, and external containment.
// No app.js, migrations, providers, .env loading, or fallback database.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const Module = require('node:module');
const path = require('node:path');
const http = require('node:http');
const pg = require('pg');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const endpoint = 'postgresql://revv_panel@127.0.0.1:55459/revv_public_intake_test';
const password = 'A1-synthetic-original-password';
const nextPassword = 'A1-synthetic-replacement-password';
const secret = 'A1-synthetic-session-signing-key';
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Error(`A1 barrier timeout: ${label}`)), 7000);
    })]);
  } finally { clearTimeout(timer); }
}
function cacheModule(id, exports) {
  const filename = require.resolve(id);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

async function withFixture(t, run) {
  assert.equal(process.env.A1_ACCOUNT_MUTATION_TEST_DATABASE_URL === endpoint, true,
    'Explicit dedicated A1 local database authorization required');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(process.env.NODE_OPTIONS || '', /--require=\S*qa-containment\.cjs(?:\s|$)/);
  assert.match(process.versions.node.split('.')[0], /^(20|22)$/);
  const savedEnv = process.env;
  const savedCache = new Map(Object.entries(require.cache));
  const src = path.resolve(__dirname, '../src') + path.sep;
  const schema = `a1_accounts_${randomUUID().replaceAll('-', '')}`;
  assert.match(schema, /^a1_accounts_[a-f0-9]{32}$/);
  let server, port, pool, admin, schemaCreated = false;
  const controls = { observe: null }, effects = [];
  const forbidden = () => { effects.push('forbidden-effect'); throw Error('A1 external effect forbidden'); };
  const mocks = [];
  const mock = (object, method, fn) => mocks.push(t.mock.method(object, method, fn));
  try {
    // Supply only synthetic application settings; never inherit libpq/provider secrets.
    process.env = { NODE_ENV: 'test', NODE_OPTIONS: savedEnv.NODE_OPTIONS,
      DATABASE_URL: endpoint, PGSSLMODE: 'disable', JWT_SECRET: secret };
    assert.equal(process.env.REVV_SMS_AUTOPROVISION, undefined);
    mock(global, 'fetch', forbidden);
    mock(require('node:https'), 'request', forbidden);
    mock(require('node:https'), 'get', forbidden);
    mock(require('node:tls'), 'connect', forbidden);
    mock(require('node:dgram').Socket.prototype, 'send', forbidden);
    for (const method of ['exec', 'execFile', 'spawn', 'fork', 'execSync', 'execFileSync', 'spawnSync']) {
      mock(require('node:child_process'), method, forbidden);
    }
    const net = require('node:net'), connect = net.Socket.prototype.connect;
    mock(net.Socket.prototype, 'connect', function (...args) {
      const input = Array.isArray(args[0]) ? args[0] : args;
      const options = input[0];
      const host = typeof options === 'object' ? options.host : input[1];
      const destination = Number(typeof options === 'object' ? options.port : options);
      if (options?.path || host !== '127.0.0.1' || ![55459, port].includes(destination)) return forbidden();
      return connect.apply(this, args); // Retains Hermes' external containment guard.
    });
    const load = Module._load;
    mock(Module, '_load', function (id, ...args) {
      if (id === 'dotenv' || id === 'dotenv/config') return { config: () => ({ parsed: {} }) };
      return load.call(this, id, ...args);
    });
    const cfg = { host: '127.0.0.1', port: 55459, database: 'revv_public_intake_test',
      user: 'revv_panel', password: '', ssl: false, connectionTimeoutMillis: 2000,
      statement_timeout: 12000, max: 8 };
    admin = new pg.Pool({ ...cfg, max: 1, options: '-c search_path=pg_catalog' });
    const { rows: [identity] } = await admin.query(`SELECT current_database() AS db,
      host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS role,
      pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()`);
    assert.deepEqual(identity, { db: 'revv_public_intake_test', host: '127.0.0.1', port: 55459,
      role: 'revv_panel', owner: 'revv_panel' }, 'Dedicated owned local database required');
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    class ObservedClient extends pg.Client {
      query(...args) {
        const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
        controls.observe?.(sql, args[1], this.processID);
        return super.query(...args);
      }
    }
    pool = new pg.Pool({ ...cfg, Client: ObservedClient, options: `-c search_path=${schema}` });
    await pool.query(`CREATE TABLE shops (id TEXT PRIMARY KEY, name TEXT NOT NULL, onboarded BOOLEAN DEFAULT TRUE,
        is_internal_test_shop BOOLEAN NOT NULL DEFAULT FALSE,
        phone TEXT, address TEXT, city TEXT, state TEXT, zip TEXT);
      CREATE TABLE customers (id UUID PRIMARY KEY, shop_id TEXT REFERENCES shops(id), name TEXT, phone TEXT);
      CREATE TABLE users (id UUID PRIMARY KEY, shop_id TEXT REFERENCES shops(id), name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL, phone TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL,
        customer_id UUID, revoke_all_before TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE revoked_tokens (id UUID PRIMARY KEY, token_jti TEXT UNIQUE, user_id UUID);
      CREATE TABLE vehicles (id UUID PRIMARY KEY, year INTEGER, make TEXT, model TEXT, color TEXT);
      CREATE TABLE repair_orders (id UUID PRIMARY KEY, shop_id TEXT REFERENCES shops(id),
        vehicle_id UUID, customer_id UUID, ro_number TEXT UNIQUE, status TEXT DEFAULT 'intake',
        created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE mutation_audit (user_id UUID, operation TEXT);
      CREATE TABLE fail_mutation (user_id UUID PRIMARY KEY);
      CREATE FUNCTION record_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO mutation_audit VALUES (COALESCE(NEW.id, OLD.id), TG_OP);
        RETURN COALESCE(NEW, OLD);
      END $$;
      CREATE TRIGGER mutation_audit AFTER INSERT OR UPDATE OR DELETE ON users
        FOR EACH ROW EXECUTE FUNCTION record_mutation();
      CREATE FUNCTION fail_account_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF EXISTS (SELECT 1 FROM fail_mutation WHERE user_id = NEW.id) THEN
          RAISE EXCEPTION 'synthetic A1 deferred SQL failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE CONSTRAINT TRIGGER fail_account_commit AFTER UPDATE ON users
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_account_commit();`);
    for (const id of Object.keys(require.cache)) if (id.startsWith(src)) delete require.cache[id];
    // Only connection construction and external effect adapters are replaced.
    // No fake SQL, auth, roles, clocks, router handlers or HTTP stream injection.
    cacheModule('pg', { ...pg, Pool: class { constructor() { return pool; } } });
    cacheModule('../src/services/mailer', { sendMail: forbidden });
    cacheModule('../src/services/email', { sendEmail: forbidden });
    cacheModule('../src/utils/discord', { sendDiscordEmbed: forbidden });
    cacheModule('../src/services/sms', { sendSMS: forbidden, sendStaffSMS: forbidden, isConfiguredForShop: forbidden });
    cacheModule('../src/services/stripe', { getStripeClient: forbidden });
    cacheModule('../src/services/openai', { getOpenAI: forbidden, aiModel: forbidden, completionText: forbidden });
    const app = express();
    app.use(express.json({ limit: '16kb' }));
    app.use('/api/users', require('../src/routes/users'));
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/ros', require('../src/routes/ros'));
    // Keep parser failures bounded too; do not emit submitted bodies or stacks.
    app.use((error, _req, res, _next) => res.status(error.status === 400 ? 400 : 500)
      .json({ error: 'Invalid HTTP request' }));
    assert.equal(require('../src/db').pool, pool);
    server = http.createServer(app);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    function request(method, route, body, token) {
      return new Promise((resolve, reject) => {
        const data = body === undefined ? '' : JSON.stringify(body);
        const req = http.request({ hostname: '127.0.0.1', port, method, path: route, agent: false,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
            ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { text += chunk; });
          res.on('error', () => reject(Error('A1 HTTP response failed')));
          res.on('end', () => {
            try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
            catch { reject(Error('A1 HTTP response was not JSON')); }
          });
        });
        req.setTimeout(15000, () => req.destroy(Error('A1 HTTP timeout')));
        req.on('error', () => reject(Error('A1 loopback HTTP request failed')));
        req.end(data);
      });
    }
    const shop = `a1_${randomUUID()}`, otherShop = `a1_${randomUUID()}`;
    await pool.query('INSERT INTO shops (id, name) VALUES ($1, $2), ($3, $2)', [shop, 'Synthetic A1 shop', otherShop]);
    const repairOrders = [];
    for (const shopId of [shop, otherShop]) {
      const ro = { id: randomUUID(), shop_id: shopId, customer_id: randomUUID(), vehicle_id: randomUUID() };
      await pool.query(`INSERT INTO customers (id, shop_id, name, phone)
        VALUES ($1, $2, 'Synthetic A1 customer', '5550100003')`, [ro.customer_id, shopId]);
      await pool.query(`INSERT INTO vehicles (id, year, make, model, color)
        VALUES ($1, 2020, 'Synthetic', 'A1 fixture vehicle', 'Blue')`, [ro.vehicle_id]);
      await pool.query(`INSERT INTO repair_orders (id, shop_id, customer_id, vehicle_id, ro_number)
        VALUES ($1, $2, $3, $4, $5)`, [ro.id, shopId, ro.customer_id, ro.vehicle_id, `A1-${ro.id}`]);
      repairOrders.push(ro);
    }
    const hash = await bcrypt.hash(password, 10);
    async function user(role, shopId = shop, id = randomUUID()) {
      const row = { id, shop_id: shopId, email: `${randomUUID()}@example.test`, role };
      await pool.query(`INSERT INTO users (id, shop_id, name, email, password_hash, role)
        VALUES ($1, $2, 'Synthetic A1 account', $3, $4, $5)`, [id, shopId, row.email, hash, role]);
      return row;
    }
    async function login(row, credential = password) {
      const response = await request('POST', '/api/auth/login', { email: row.email, password: credential });
      assert.equal(response.status, 200, 'Real login must succeed');
      assert.equal(typeof response.body.token, 'string');
      return response.body.token;
    }
    const snapshot = async id => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
    const writes = async id => Number((await pool.query('SELECT count(*) AS n FROM mutation_audit WHERE user_id = $1', [id])).rows[0].n);
    async function unchanged(row, before, count) {
      assert.equal(JSON.stringify(await snapshot(row.id)) === JSON.stringify(before), true, 'Account row must remain byte-equivalent');
      assert.equal(await writes(row.id), count, 'No committed account writes');
      assert.equal(await bcrypt.compare(password, (await snapshot(row.id)).password_hash), true, 'Original credential retained');
    }
    async function sessions(token, expected) {
      for (const route of ['/api/auth/me', '/api/ros']) {
        const response = await request('GET', route, undefined, token);
        assert.equal(response.status, expected, `Real ${route} session boundary`);
        if (expected === 200 && route === '/api/ros') {
          const shopId = jwt.verify(token, secret).shop_id;
          const own = repairOrders.find(ro => ro.shop_id === shopId);
          assert.ok(own, 'Authorized session belongs to a seeded shop');
          assert.deepEqual(response.body.ros.map(ro => ({ id: ro.id, shop_id: ro.shop_id,
            customer_id: ro.customer_id, vehicle_id: ro.vehicle_id })), [own],
          'Authorized RO list contains exactly its own seeded RO and no other-shop RO');
        }
      }
    }
    async function cutoff(id) {
      return (await pool.query(`SELECT revoke_all_before AS text,
        (EXTRACT(EPOCH FROM revoke_all_before::timestamptz) * 1000000)::bigint::text AS us,
        (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint::text AS now
        FROM users WHERE id = $1`, [id])).rows[0];
    }
    await run({ app, baseUrl, pool, controls, request, user, login, snapshot, writes, unchanged, sessions, cutoff,
      shop, otherShop, repairOrders, claims: token => jwt.verify(token, secret),
      // Customer login is intentionally retired; mint a synthetic legacy customer
      // session with the actual precise issuer solely to test denial at staff routes.
      customerToken: row => require('../src/middleware/auth').issueSessionToken(row) });
    assert.deepEqual(effects, [], 'No external effect adapters may be invoked');
  } finally {
    controls.observe = null;
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    try { if (pool) await pool.end(); }
    finally {
      try {
        if (schemaCreated) {
          await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
          assert.equal((await admin.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema])).rowCount, 0);
        }
      } finally {
        if (admin) await admin.end();
        for (const item of mocks.reverse()) item.mock.restore();
        process.env = savedEnv;
        for (const id of Object.keys(require.cache)) if (!savedCache.has(id) || id.startsWith(src)) delete require.cache[id];
        for (const [id, value] of savedCache) require.cache[id] = value;
      }
    }
  }
}
module.exports = { withFixture, password, nextPassword, deferred, bounded };
