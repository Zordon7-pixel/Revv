'use strict';
// Diagnostic only: real PG, initDb/runMigrations, mounted issuers and central auth.
// HTTP seam: in-memory Express streams (no listener); every DB call executes on PG.
// No app.js import: its provider jobs/listener are outside this diagnostic.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, createHash } = require('node:crypto');
const { Readable, Writable } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const pg = require('pg');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const password = 'synthetic-pg-issuer-password';
const secret = 'synthetic-pg-issuer-key-only';
const endpoint = 'postgresql://revv_panel@127.0.0.1:55459/revv_public_intake_test';
const schemaPattern = /^auth_issuer_p3_[a-f0-9]{32}$/;

// The baseline schema at e360a85 has exactly one additive difference from this
// integrated schema: the ordinary-shop policy column. Preserve the historical
// error code/message and per-shape sets; do not allowlist a new SQL failure.
const baselineSchemaSha = '792f6d662644b367632004200fb365d7ec13d1dc4e1df5c7d9591518dff1ce00';
const integratedSchemaSha = 'c9ad8abcb4acfbf70a48a9f6fb9f576aab262a4a31861ee8f0efdbb04e9013fd';
function verifySchemaFingerprintDelta() {
  const sql = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.pg.sql'), 'utf8');
  const hash = value => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(sql), integratedSchemaSha, 'unreviewed schema SQL change');
  assert.equal(hash(sql.replace('  is_internal_test_shop BOOLEAN NOT NULL DEFAULT FALSE,\n', '')),
    baselineSchemaSha, 'only the exact additive policy column may differ from baseline');
}


// Exact startup-only observations shared by HOST-BASE-P3-realPG.log and HOST-P3B-realPG.log.
// This diagnostic is not migration-clean acceptance; all raw SQL/warnings still print.
const baselineErrors = [
  ["42703", "column \"customer_id\" does not exist", "792f6d662644b367632004200fb365d7ec13d1dc4e1df5c7d9591518dff1ce00"],
  ["42703", "column \"employee_id\" does not exist", "f067149d564ddd79e6c5a8c2d798350173b3f75a44cdef69c7132886042c51c3"],
  ["42703", "column \"message\" does not exist", "e4172f4a4c537535d0090e0449dc393b112333fb13afae9140239a54601d6c0e"],
  ["42703", "column \"notes\" does not exist", "77de097b4f37058f679be856ee9f558443aad7740532bcd7511323d3a966f907"],
  ["42703", "column \"notes\" does not exist", "f9ab9f7e79ae10a4e4facd42c0b6a7c2b44f527b62f74e46840f16134e8ae742"],
  ["42703", "column \"type\" does not exist", "0f4a2a45f88cd1e23c896f6abd8d982435b2854a84326976d844f774afd921f3"],
  ["42703", "column \"type\" does not exist", "4eb02e61bad9c32df7b575769e90bd44bc8891caae070fcc4a59d8dc949dcd19"],
  ["42804", "foreign key constraint \"delivery_fee_settings_shop_id_fkey\" cannot be implemented", "87993931d52d8552b2cdf8903ee6f8a6140e97cfdd89ed40b3c54cd02948d5c1"],
  ["42804", "foreign key constraint \"inspections_ro_id_fkey\" cannot be implemented", "03b3e3a5912bdac754f2fdea4323ddba1f4852c69addfd3a1becf2943992ee1d"],
  ["42804", "foreign key constraint \"market_config_shop_id_fkey\" cannot be implemented", "792f6d662644b367632004200fb365d7ec13d1dc4e1df5c7d9591518dff1ce00"],
  ["42804", "foreign key constraint \"rental_inventory_items_shop_id_fkey\" cannot be implemented", "18e06272c3c4f636539b45dfdbcbe8f16ed51e7edb1b12529a1470e04960e103"],
  ["42804", "foreign key constraint \"ro_internal_notes_ro_id_fkey\" cannot be implemented", "47c2f0f33833921147b347ab77b096fe7b1d31b8a3a30d53bdafa09efc10cc07"],
  ["42804", "foreign key constraint \"ro_inventory_items_ro_id_fkey\" cannot be implemented", "3a199e5a3f4b47df3b7908784078d3555f00c61ec26de5a3425ac9c8332f40cb"],
  ["42804", "foreign key constraint \"ro_inventory_items_shop_id_fkey\" cannot be implemented", "3a199e5a3f4b47df3b7908784078d3555f00c61ec26de5a3425ac9c8332f40cb"],
  ["42804", "foreign key constraint \"ro_operations_ro_id_fkey\" cannot be implemented", "6fd2efc4426132e27c8c02c0d16aec9002c3c8aa33ebeb759ce8e686ab52cf85"],
  ["42804", "foreign key constraint \"shop_reviews_ro_id_fkey\" cannot be implemented", "17c99c8033d628c51fd644820884daa540919d59f623c3a1aa80a9398bfaa16c"],
  ["42804", "foreign key constraint \"shop_reviews_shop_id_fkey\" cannot be implemented", "17c99c8033d628c51fd644820884daa540919d59f623c3a1aa80a9398bfaa16c"],
  ["42804", "foreign key constraint \"sms_messages_ro_id_fkey\" cannot be implemented", "02bc3727e0226af3235eceaff2623796b8d4f47787688ba3d9fa33cae35a9211"],
  ["42804", "foreign key constraint \"sms_messages_shop_id_fkey\" cannot be implemented", "02bc3727e0226af3235eceaff2623796b8d4f47787688ba3d9fa33cae35a9211"],
  ["42804", "foreign key constraint \"sms_opt_outs_shop_id_fkey\" cannot be implemented", "1666e4ef2c72f48f54465193c0e8909710f45cb49f776a68edcb447c66004fff"],
  ["42804", "foreign key constraint \"storage_charges_ro_id_fkey\" cannot be implemented", "3a2329ab80dc81ea892342d60aa081c777799810893ab0b74adf7d5866d33a5a"],
  ["42804", "foreign key constraint \"storage_charges_shop_id_fkey\" cannot be implemented", "3a2329ab80dc81ea892342d60aa081c777799810893ab0b74adf7d5866d33a5a"],
  ["42P01", "relation \"inspection_items\" does not exist", "529bd6542c6230560f2f48efcacfa3317a5eaf1cb1def4fbdf01791d623adcbb"],
  ["42P01", "relation \"inspections\" does not exist", "4887f10bbdc74503186e58f2906a764091e589e7b0412113979cac3d88ada0ab"],
  ["42P01", "relation \"inspections\" does not exist", "9b06c3ea2d73f6ebceac221beb1bbb8d35f2b3022ac8365ee58fa3d00ef30b77"],
  ["42P01", "relation \"inspections\" does not exist", "f90aea36a2506fd4a57cc88ed52bc0fcb3fc556ba7bc7514372b99dd56f088b6"],
  ["42P01", "relation \"rental_inventory_items\" does not exist", "bbd492222b8c59298d9dae044277715e65e5a70ebbd16090a037c7249e2bbffc"],
  ["42P01", "relation \"ro_inventory_items\" does not exist", "8a8168dbbe528889dc29e178647af0c6f07082543c6d1abca00f62f5d7328c6d"],
  ["42P01", "relation \"ro_inventory_items\" does not exist", "af8470a7f17dda789f793bda4ca24bbbd279342f54728341aa3da913630330af"],
  ["42P01", "relation \"ro_inventory_items\" does not exist", "b2a562a6f16bb48d216ebfaf8429045983c400bc8d714c5f60eb361ffb93dcf1"],
  ["42P01", "relation \"ro_operations\" does not exist", "056c73731ea6f6cd5f6f0ed2cc6718e298dfed00a0193e09cfa83c3acaaaed93"],
  ["42P01", "relation \"ro_operations\" does not exist", "66990b49fa34cde0aa58c4f7e54e0b11f593af376820f7bfcae1c5d5246bb981"],
  ["42P01", "relation \"shop_reviews\" does not exist", "77ebb97a75daf118604383d24864855b3f24079ce3f7ce53e1125375f5c8ee0e"],
  ["42P01", "relation \"sms_messages\" does not exist", "33aaef5bd146c08ec73468d06f3529f52325ddba78630aa1b5fab6aaaa2f7d08"],
  ["42P01", "relation \"sms_messages\" does not exist", "6d97565fd3aba8dd18b688340ea4960d6ac7d9573f2036392a6bd30add38115f"],
  ["42P01", "relation \"sms_messages\" does not exist", "763d980d152e8657338682f078323bfbb260c56ce4af9371ef8c4df1b8ba771d"],
];
const baselineWarnings = [
  ["warn", "[migrate] alter warning: column \"notes\" does not exist"],
  ["warn", "[migrate] alter warning: column \"type\" does not exist"],
  ["warn", "[migrate] alter warning: foreign key constraint \"delivery_fee_settings_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"inspections_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"rental_inventory_items_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"ro_internal_notes_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"ro_inventory_items_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"ro_inventory_items_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"ro_operations_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"shop_reviews_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"shop_reviews_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"sms_messages_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"sms_messages_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"sms_opt_outs_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"storage_charges_ro_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: foreign key constraint \"storage_charges_shop_id_fkey\" cannot be implemented"],
  ["warn", "[migrate] alter warning: relation \"inspection_items\" does not exist"],
  ["warn", "[migrate] alter warning: relation \"inspections\" does not exist"],
  ["warn", "[migrate] alter warning: relation \"rental_inventory_items\" does not exist"],
  ["warn", "[migrate] alter warning: relation \"ro_inventory_items\" does not exist"],
  ["warn", "[migrate] alter warning: relation \"ro_operations\" does not exist"],
  ["warn", "[migrate] alter warning: relation \"shop_reviews\" does not exist"],
  ["warn", "[migrate] alter warning: relation \"sms_messages\" does not exist"],
  ["warn", "[migrate] schemaSql warning: column \"customer_id\" does not exist"],
  ["warn", "[migrate] schemaSql warning: foreign key constraint \"market_config_shop_id_fkey\" cannot be implemented"],
];
const baselineByShape = {
  "fresh UUID": {
    "errors": [
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      10,
      11,
      13,
      14,
      16,
      18,
      19,
      21,
      22,
      23,
      24,
      25,
      26,
      27,
      28,
      29,
      30,
      31,
      32,
      33,
      34,
      35
    ],
    "warnings": [
      0,
      1,
      2,
      3,
      4,
      5,
      7,
      8,
      10,
      12,
      13,
      15,
      16,
      17,
      18,
      19,
      20,
      21,
      22
    ]
  },
  "legacy TEXT shop / UUID user": {
    "errors": [
      1,
      2,
      3,
      4,
      5,
      6,
      8,
      9,
      11,
      12,
      14,
      15,
      17,
      20,
      22,
      23,
      24,
      25,
      27,
      28,
      29,
      30,
      31,
      32,
      33,
      34,
      35
    ],
    "warnings": [
      0,
      1,
      3,
      5,
      6,
      8,
      9,
      11,
      14,
      16,
      17,
      19,
      20,
      21,
      22,
      24
    ]
  },
  "legacy UUID users missing customer_id": {
    "errors": [
      0,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      10,
      11,
      13,
      14,
      16,
      18,
      19,
      21,
      22,
      23,
      24,
      25,
      26,
      27,
      28,
      29,
      30,
      31,
      32,
      33,
      34,
      35
    ],
    "warnings": [
      0,
      1,
      2,
      3,
      4,
      5,
      7,
      8,
      10,
      12,
      13,
      15,
      16,
      17,
      18,
      19,
      20,
      21,
      22,
      23
    ]
  },
  "legacy TEXT shop / UUID users missing customer_id": {
    "errors": [
      1,
      2,
      3,
      4,
      5,
      6,
      8,
      9,
      11,
      12,
      14,
      15,
      17,
      20,
      22,
      23,
      24,
      25,
      27,
      28,
      29,
      30,
      31,
      32,
      33,
      34,
      35
    ],
    "warnings": [
      0,
      1,
      3,
      5,
      6,
      8,
      9,
      11,
      14,
      16,
      17,
      19,
      20,
      21,
      22,
      24
    ]
  }
};

function config() {
  // Exact, credential-free test endpoint. Never inherit libpq or DATABASE_URL options.
  assert.equal(process.env.PUBLIC_INTAKE_TEST_DATABASE_URL, endpoint);
  assert.match(process.env.NODE_OPTIONS || '', /--require=\S*qa-containment\.cjs(?:\s|$)/);
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(process.versions.node.split('.')[0], /^(20|22)$/);
  return { host: '127.0.0.1', port: 55459, database: 'revv_public_intake_test',
    user: 'revv_panel', password: '', ssl: false, connectionTimeoutMillis: 2000,
    statement_timeout: 15000, max: 2 };
}

function inject(app, method, url, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const req = Readable.from(data.length ? [data] : []);
    req.method = method; req.url = url;
    req.headers = { host: '127.0.0.1', 'content-type': 'application/json',
      'content-length': String(data.length), ...(token ? { authorization: `Bearer ${token}` } : {}) };
    req.socket = req.connection = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = new Writable({ write(chunk, _encoding, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
    res.statusCode = 200; res.headers = {};
    res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
    res.getHeader = name => res.headers[name.toLowerCase()];
    res.removeHeader = name => { delete res.headers[name.toLowerCase()]; };
    res.end = chunk => { if (chunk) chunks.push(Buffer.from(chunk)); Writable.prototype.end.call(res); };
    res.on('error', reject);
    res.on('finish', () => {
      try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }); }
      catch (error) { reject(error); }
    });
    app.handle(req, res, reject);
  });
}

function cacheModule(id, exports) {
  const filename = require.resolve(id);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

async function columns(pool) {
  return (await pool.query(`SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users'
    ORDER BY ordinal_position`)).rows;
}

async function withSchema(t, cfg, admin, shape, run) {
  const schema = `auth_issuer_p3_${randomUUID().replaceAll('-', '')}`;
  assert.match(schema, schemaPattern);
  const errors = [], warnings = [], effects = [];
  const controls = { observe: null };
  let stage = 'fixture';
  const record = (error, sql) => {
    const entry = { stage, code: error.code || null, message: error.message,
      detail: error.detail || null, table: error.table || null, column: error.column || null,
      sql: sql.replace(/\s+/g, ' ').trim(), sqlSha256: createHash('sha256').update(sql).digest('hex') };
    errors.push(entry);
    // Print immediately, including errors swallowed by application catch blocks.
    t.diagnostic(`PG_ERROR ${JSON.stringify(entry)}`);
  };
  class RecordingClient extends pg.Client {
    query(...args) {
      const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '<unknown SQL>';
      controls.observe?.(sql, args[1]);
      const callbackIndex = args.length - 1;
      if (typeof args[callbackIndex] === 'function') {
        const callback = args[callbackIndex];
        args[callbackIndex] = (error, result) => {
          if (error) record(error, sql);
          callback(error, result);
        };
        return super.query(...args);
      }
      try {
        return super.query(...args).catch(error => { record(error, sql); throw error; });
      } catch (error) { record(error, sql); throw error; }
    }
  }
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ ...cfg, Client: RecordingClient, options: `-c search_path=${schema}` });
  const src = path.resolve(__dirname, '../src') + path.sep;
  const savedCache = new Map(Object.entries(require.cache));
  for (const id of Object.keys(require.cache)) if (id.startsWith(src)) delete require.cache[id];
  const consoleMocks = ['warn', 'error'].map(level => {
    const original = console[level];
    return t.mock.method(console, level, (...args) => {
      warnings.push({ stage, level, message: args.map(String).join(' ') });
      original(...args);
    });
  });
  try {
    const { rows: [identity] } = await pool.query(`SELECT current_schema() AS schema,
      current_setting('search_path') AS path, current_database() AS db,
      host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS role`);
    assert.deepEqual(identity, { schema, path: schema, db: 'revv_public_intake_test',
      host: '127.0.0.1', port: 55459, role: 'revv_panel' });
    t.diagnostic(`SCHEMA ${JSON.stringify({ shape, ...identity })}`);
    // Replace only connection construction; actual db helpers and migrations remain intact.
    cacheModule('pg', { ...pg, Pool: class { constructor() { return pool; } } });
    cacheModule('../src/services/openai', {
      getOpenAI() { effects.push('provider-denied'); throw Error('Provider forbidden'); },
      aiModel() { effects.push('provider-denied'); throw Error('Provider forbidden'); },
      completionText() { effects.push('provider-denied'); throw Error('Provider forbidden'); },
    });
    cacheModule('../src/services/mailer', { sendMail: async () => {
      effects.push('mail-denied'); throw Error('Mail forbidden');
    } });
    cacheModule('../src/utils/discord', { sendDiscordEmbed: async () => { effects.push('discord-recorded'); } });
    process.env.DATABASE_URL = endpoint;
    process.env.PGSSLMODE = 'disable';
    process.env.JWT_SECRET = secret;
    process.env.DEMO_OWNER_EMAIL = '';
    process.env.REVV_SMS_AUTOPROVISION = 'false';
    delete process.env.MASTER_PASSWORD;
    const db = require('../src/db');
    const { runMigrations } = require('../src/db/migrate');
    assert.equal(db.pool, pool);
    assert.equal(require('../src/db/postgres').pool, pool);

    let legacy;
    if (shape.existing) {
      assert.ok(['text', 'uuid'].includes(shape.shopType));
      await pool.query(`CREATE TABLE shops (id ${shape.shopType} PRIMARY KEY, name TEXT NOT NULL,
        onboarded BOOLEAN DEFAULT FALSE, phone TEXT, address TEXT, city TEXT, state TEXT, zip TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW());
        CREATE TABLE users (id UUID PRIMARY KEY, shop_id ${shape.shopType} REFERENCES shops(id) ON DELETE SET NULL,
        name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        role TEXT DEFAULT 'staff', ${shape.missingCustomer ? '' : 'customer_id UUID,'}
        created_at TIMESTAMPTZ DEFAULT NOW())`);
      legacy = { id: randomUUID(), shop_id: shape.shopType === 'text' ? `legacy_${randomUUID()}` : randomUUID(),
        email: `${randomUUID()}@example.test` };
      await pool.query('INSERT INTO shops (id, name) VALUES ($1, $2)', [legacy.shop_id, 'Synthetic legacy shop']);
      await pool.query(`INSERT INTO users (id, shop_id, name, email, password_hash, role)
        VALUES ($1, $2, $3, $4, $5, 'owner')`,
      [legacy.id, legacy.shop_id, 'Synthetic legacy owner', legacy.email, bcrypt.hashSync(password, 10)]);
    }
    const snapshots = [await columns(pool)], startup = [];
    for (let iteration = 1; iteration <= 2; iteration++) {
      stage = `startup-${iteration}`;
      const result = { iteration, initDb: 'not-run', runMigrations: 'not-run' };
      try {
        await db.initDb(); result.initDb = 'returned';
        // Same order as app.js; migration SQL is NOT rewritten for schema isolation.
        // Its public.users existence probe is metadata-only and is reported as a seam.
        await runMigrations(); result.runMigrations = 'returned';
      } catch (error) {
        result.thrown = { code: error.code || null, message: error.message };
        t.diagnostic(`STARTUP_THROW ${JSON.stringify(result)}`);
      }
      snapshots.push(await columns(pool));
      startup.push(result);
    }
    t.diagnostic(`STARTUP ${JSON.stringify({ startup, snapshots })}`);
    await t.test('two startup runs retain the observed users columns and identifier types', () => {
      assert.deepEqual(snapshots[1], snapshots[2], 'second startup must not change users columns');
      const names = snapshots[2].map(c => c.column_name);
      assert.ok(names.includes('revoke_all_before'));
      assert.equal(names.includes('customer_id'), !shape.missingCustomer,
        'diagnostic: pre-existing missing customer_id remains missing; do not patch the fixture');
      assert.equal(snapshots[2].find(c => c.column_name === 'id')?.data_type, 'uuid');
      assert.equal(snapshots[2].find(c => c.column_name === 'shop_id')?.data_type, shape.shopType);
      assert.equal(snapshots[2].find(c => c.column_name === 'shop_id')?.is_nullable, 'YES');
      assert.equal(snapshots[2].find(c => c.column_name === 'role')?.data_type, 'text');
      if (shape.existing) assert.equal(snapshots[0].some(c => c.column_name === 'customer_id'), !shape.missingCustomer);
      else assert.deepEqual(snapshots[0], []);
    });
    await t.test('startup returns twice with no NEW baseline warning/error signatures (not migration-clean)', () => {
      verifySchemaFingerprintDelta();
      assert.ok(startup.every(s => s.initDb === 'returned' && s.runMigrations === 'returned'), JSON.stringify(startup));
      const baseline = baselineByShape[shape.name];
      assert.ok(baseline, 'unknown shape requires explicit diagnostic baseline');
      const allowedErrors = new Set(baseline.errors.map(i => JSON.stringify(baselineErrors[i])));
      const allowedWarnings = new Set(baseline.warnings.map(i => JSON.stringify(baselineWarnings[i])));
      assert.deepEqual(errors.filter(e => !allowedErrors.has(JSON.stringify([e.code, e.message,
        e.sqlSha256 === integratedSchemaSha ? baselineSchemaSha : e.sqlSha256]))), [], 'NEW startup SQL signature');
      assert.deepEqual(warnings.filter(w => !allowedWarnings.has(JSON.stringify([w.level, w.message]))), [], 'NEW startup warning signature');
      t.diagnostic(`BASELINE_DEBT_OBSERVED errors=${errors.length} warnings=${warnings.length}; NOT migration-clean`);
    });

    stage = 'routes';
    const app = express(); app.use(express.json());
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/superadmin', require('../src/routes/superadmin'));
    const staff = express.Router();
    staff.get('/session', require('../src/middleware/auth'), (req, res) => res.json({ user: req.user }));
    app.use('/api/issuer-pg-probe', staff);
    const request = (method, url, body, token) => inject(app, method, url, body, token);
    const claims = token => jwt.verify(token, secret);
    const session = token => request('GET', '/api/issuer-pg-probe/session', undefined, token);
    async function login(row) {
      const response = await request('POST', '/api/auth/login', { email: row.email, password });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const issued = claims(response.body.token);
      assert.equal(issued.id, row.id); assert.ok(issued.jti); assert.equal(issued.exp - issued.iat, 604800);
      return response.body.token;
    }
    async function register() {
      const response = await request('POST', '/api/auth/shop-register', { name: 'Synthetic PG Owner',
        email: `${randomUUID()}@example.test`, password, shop_name: 'Synthetic PG shop' });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      const row = await db.dbGet('SELECT * FROM users WHERE id = $1', [response.body.user.id]);
      assert.equal(await bcrypt.compare(password, row.password_hash), true);
      assert.notEqual(row.password_hash, password);
      assert.equal(claims(response.body.token).id, row.id);
      return { row, token: response.body.token };
    }
    async function actor() {
      const row = { id: randomUUID(), email: `${randomUUID()}@example.test` };
      await db.dbRun(`INSERT INTO users (id, name, email, password_hash, role, shop_id)
        VALUES ($1, $2, $3, $4, 'superadmin', NULL)`,
      [row.id, 'Synthetic superadmin', row.email, bcrypt.hashSync(password, 10)]);
      return { row, token: await login(row) };
    }
    async function support(target, adminActor) {
      const response = await request('POST', '/api/superadmin/impersonate', { user_id: target.id }, adminActor.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const issued = claims(response.body.token);
      assert.equal(issued.id, target.id); assert.equal(issued.impersonated_by, adminActor.row.id);
      assert.equal(issued.support_impersonation, true);
      return response.body.token;
    }
    await run({ pool, db, legacy, request, session, login, register, actor, support, claims, controls });
    assert.deepEqual(errors.filter(e => e.stage === 'routes'), [], 'no SQL errors allowed during auth routes');
    await t.test('only synthetic registration Discord records; no mail or provider effects', () => {
      assert.ok(effects.every(effect => effect === 'discord-recorded'), JSON.stringify(effects));
    });
  } finally {
    consoleMocks.forEach(mock => mock.mock.restore());
    t.diagnostic(`SCHEMA_SUMMARY ${JSON.stringify({ schema, errors: errors.length, warnings, effects })}`);
    for (const id of Object.keys(require.cache)) if (id.startsWith(src) || !savedCache.has(id)) delete require.cache[id];
    for (const [id, value] of savedCache) require.cache[id] = value;
    try { await pool.end(); }
    finally {
      assert.match(schema, schemaPattern);
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      const remaining = await admin.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]);
      assert.equal(remaining.rowCount, 0);
      t.diagnostic(`CLEANUP_VERIFIED ${schema}`);
    }
  }
}

function containNetwork(t) {
  const forbidden = () => { throw Error('PG issuer diagnostic forbids provider/network effects'); };
  for (const name of ['node:http', 'node:https']) {
    t.mock.method(require(name), 'request', forbidden); t.mock.method(require(name), 'get', forbidden);
  }
  t.mock.method(global, 'fetch', forbidden);
  t.mock.method(require('node:tls'), 'connect', forbidden);
  t.mock.method(require('node:dgram').Socket.prototype, 'send', forbidden);
  const net = require('node:net'), connect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const input = Array.isArray(args[0]) ? args[0] : args;
    const options = input[0];
    const host = typeof options === 'object' ? options.host : input[1];
    const port = typeof options === 'object' ? options.port : options;
    assert.equal(options?.path, undefined, 'no alternate socket transport');
    assert.equal(host, '127.0.0.1'); assert.equal(Number(port), 55459);
    return connect.apply(this, args); // Includes the required qa-containment.cjs guard.
  });
  const load = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    if (/^(openai|twilio|nodemailer|stripe|@aws-sdk)(\/|$)/.test(id)) forbidden();
    if (id === 'dotenv' || id === 'dotenv/config') return { config: () => ({ parsed: {} }) };
    return load.call(this, id, ...args);
  });
}

if (require.main === module) test('real PG issuer/schema compatibility diagnostic (no skipped database failures)', async t => {
  const cfg = config();
  containNetwork(t);
  const admin = new pg.Pool({ ...cfg, max: 1, options: '-c search_path=pg_catalog' });
  try {
    // If sandbox denies PG, fail here once before CREATE SCHEMA. Never bypass/retry.
    const { rows: [identity] } = await admin.query(`SELECT current_database() AS db,
      host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS role,
      current_setting('search_path') AS path`);
    assert.deepEqual(identity, { db: 'revv_public_intake_test', host: '127.0.0.1',
      port: 55459, role: 'revv_panel', path: 'pg_catalog' });

    for (const shape of [
      { name: 'fresh UUID', shopType: 'uuid', existing: false, missingCustomer: false },
      { name: 'legacy TEXT shop / UUID user', shopType: 'text', existing: true, missingCustomer: false },
      { name: 'legacy UUID users missing customer_id', shopType: 'uuid', existing: true, missingCustomer: true },
      { name: 'legacy TEXT shop / UUID users missing customer_id', shopType: 'text', existing: true, missingCustomer: true },
    ]) await t.test(shape.name, async s => withSchema(s, cfg, admin, shape, async h => {
      if (shape.missingCustomer) {
        await s.test('pre-existing owner survives startup; login-issued token must reach staff auth with 200', async c => {
          const stored = await h.db.dbGet('SELECT * FROM users WHERE id = $1', [h.legacy.id]);
          assert.equal(stored.shop_id, h.legacy.shop_id);
          assert.equal(Object.hasOwn(stored, 'customer_id'), false);
          const token = await h.login(stored), response = await h.session(token);
          c.diagnostic(JSON.stringify({ login: 200, staffAuth: response.status, error: response.body.error,
            customerColumn: 'absent after two actual startup runs' }));
          assert.equal(response.status, 200, 'preserved compatibility expectation; real 42703 must remain RED');
          assert.equal((await h.request('GET', '/api/auth/me', undefined, token)).status, 200);
          const registered = await h.register();
          assert.equal((await h.session(registered.token)).status, 200);
          const adminActor = await h.actor();
          assert.equal((await h.session(await h.support(stored, adminActor))).status, 200);
          // Missing binding never grants customer access; do not add a fixture column.
          await h.pool.query("UPDATE users SET role = 'customer' WHERE id = $1", [registered.row.id]);
          const customerSupport = await h.support(registered.row, adminActor);
          const portal = express.Router();
          portal.get('/shop', require('../src/middleware/auth'), (_req, res) => res.json({ ok: true }));
          const portalApp = express(); portalApp.use('/api/portal', portal);
          assert.equal((await inject(portalApp, 'GET', '/api/portal/shop', undefined, customerSupport)).status, 401);
        });
        return;
      }
      await s.test('registered canonical owner: persisted bcrypt, login, session and individual revocation', async () => {
        const { row, token } = await h.register();
        assert.equal((await h.session(token)).status, 200);
        const loggedIn = await h.login(row);
        assert.equal((await h.session(loggedIn)).status, 200);
        assert.equal((await h.request('GET', '/api/auth/me', undefined, loggedIn)).status, 200);
        assert.equal((await h.request('POST', '/api/auth/login', { email: row.email, password: 'wrong-password' })).status, 401);
        assert.equal((await h.request('POST', '/api/auth/logout', {}, loggedIn)).status, 200);
        const revoked = await h.db.dbGet('SELECT * FROM revoked_tokens WHERE token_jti = $1', [h.claims(loggedIn).jti]);
        assert.equal(revoked.user_id, row.id);
        assert.equal((await h.session(loggedIn)).status, 401);
        assert.equal((await h.session(await h.login(row))).status, 200);
        if (h.legacy) assert.equal((await h.session(await h.login(h.legacy))).status, 200);
      });
      await s.test('logged-in synthetic superadmin issues accepted support token with persisted audit', async () => {
        const { row } = await h.register(), adminActor = await h.actor();
        assert.equal((await h.session(adminActor.token)).status, 200);
        const token = await h.support(row, adminActor);
        assert.equal((await h.session(token)).status, 200);
        const audit = await h.db.dbGet(`SELECT * FROM audit_log WHERE actor_id = $1 AND target_user_id = $2
          AND target_shop_id = $3 AND action = 'impersonate'`, [adminActor.row.id, row.id, row.shop_id]);
        assert.ok(audit, 'actual support audit INSERT must persist');
      });
      await s.test('same-second logout-all: old 401 AND fresh login/support 200', async c => {
        const { row } = await h.register(), adminActor = await h.actor();
        let result;
        // Bounded attempts find one measured same-second sequence using actual DB time.
        // No sleeps or Date overrides: failure to demonstrate the boundary is a failure.
        for (let attempt = 0; attempt < 6; attempt++) {
          const old = await h.login(row), oldSupport = await h.support(row, adminActor);
          assert.equal((await h.request('POST', '/api/auth/logout-all', {}, old)).status, 200);
          const stored = await h.db.dbGet(`SELECT (EXTRACT(EPOCH FROM revoke_all_before::timestamptz) * 1000000)::bigint::text AS cutoff_us FROM users WHERE id = $1`, [row.id]);
          const fresh = await h.login(row), freshSupport = await h.support(row, adminActor);
          result = { cutoff_us: stored.cutoff_us, oldIat: h.claims(old).iat,
            freshIat: h.claims(fresh).iat, supportIat: h.claims(freshSupport).iat,
            old: (await h.session(old)).status, oldSupport: (await h.session(oldSupport)).status,
            fresh: (await h.session(fresh)).status, freshSupport: (await h.session(freshSupport)).status };
          assert.ok(BigInt(h.claims(old).issued_at_us) <= BigInt(stored.cutoff_us));
          assert.ok(BigInt(h.claims(fresh).issued_at_us) > BigInt(stored.cutoff_us));
          assert.notEqual(h.claims(old).jti, h.claims(fresh).jti);
          assert.deepEqual([result.old, result.oldSupport, result.fresh, result.freshSupport], [401, 401, 200, 200]);
          c.diagnostic(`REVOCATION ${JSON.stringify(result)}`);
          if (result.oldIat === result.supportIat) break;
        }
        assert.equal(result.oldIat, result.freshIat); assert.equal(result.oldIat, result.supportIat);
      });
      for (const role of ['OWNER', 'Admin', 'null-shop owner']) {
        await s.test(`schema-permitted ${role}: issued session compatibility remains 200`, async c => {
          const { row } = await h.register();
          if (role === 'null-shop owner') await h.db.dbRun('UPDATE users SET shop_id = NULL WHERE id = $1 AND shop_id = $2', [row.id, row.shop_id]);
          else await h.db.dbRun('UPDATE users SET role = $1 WHERE id = $2 AND shop_id = $3', [role, row.id, row.shop_id]);
          const token = await h.login(row), issued = h.claims(token);
          const response = await h.request('GET', '/api/auth/me', undefined, token);
          c.diagnostic(`LEGACY_ACCOUNT ${JSON.stringify({ role: issued.role, shop_id: issued.shop_id,
            login: 200, me: response.status, error: response.body.error })}`);
          // Historical /me compatibility, not permission for tenant data without a shop.
          assert.equal(response.status, 200);
        });
      }
    }));
  } finally { await admin.end(); }
});

module.exports = { config, withSchema, inject, endpoint, containNetwork };
