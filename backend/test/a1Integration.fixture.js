'use strict';
// Synthetic integration only: NOT a production snapshot or an initDb/migration test.
// Hermes runs this with Node20/22, a dedicated owned DB and injected containment.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');

const endpoint = 'postgresql://revv_panel@127.0.0.1:55459/revv_public_intake_test';
const password = 'A1-integration-original-synthetic';
const nextPassword = 'A1-integration-replacement-synthetic';
const schemaPattern = /^a1_integration_[a-f0-9]{32}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const modes = [
  { name: 'production metadata TEXT IDs / TEXT cutoff', id: 'TEXT', cutoff: 'TEXT' },
  { name: 'UUID users ID / TEXT cutoff', id: 'UUID', cutoff: 'TEXT' },
  { name: 'TEXT IDs / TIMESTAMPTZ cutoff', id: 'TEXT', cutoff: 'TIMESTAMPTZ' },
  { name: 'UUID users ID / TIMESTAMPTZ cutoff', id: 'UUID', cutoff: 'TIMESTAMPTZ' },
];

function preflight() {
  assert.equal(process.env.A1_ACCOUNT_MUTATION_TEST_DATABASE_URL === endpoint, true,
    'Explicit dedicated A1 database authorization required; no skip/fallback');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(process.versions.node.split('.')[0], /^(20|22)$/);
  // Do not propagate arbitrary NODE_OPTIONS/preloads to the owned workers.
  const match = /^--require=(\/[^\s]+\/qa-containment\.cjs)$/.exec((process.env.NODE_OPTIONS || '').trim());
  assert.ok(match, 'Exactly one injected qa-containment.cjs preload is required');
  const preload = fs.realpathSync(match[1]);
  assert.ok(require.cache[preload], 'Containment must actually be loaded, not merely named');
  return preload;
}
function config(schema, applicationName) {
  assert.ok(schema === 'pg_catalog' || schemaPattern.test(schema), 'Owned schema required');
  assert.match(applicationName, /^a1_[a-f0-9_]+$/);
  return { host: '127.0.0.1', port: 55459, database: 'revv_public_intake_test',
    // A callback prevents pg from consulting PGPASSWORD or a local .pgpass.
    user: 'revv_panel', password: () => '', ssl: false, max: 8,
    connectionTimeoutMillis: 3000, statement_timeout: 15000, idle_in_transaction_session_timeout: 20000,
    application_name: applicationName, options: `-c search_path=${schema} -c timezone=UTC` };
}
async function bounded(promise, label, ms = 10000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Error(`A1 integration timeout: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function createSchema(pool, mode) {
  assert.ok(modes.includes(mode));
  // Production mode uses TEXT for every identifier. In the compatibility mode,
  // only users.id and its referencing user_id columns become UUID; shop/customer
  // IDs and reset/revocation primary IDs remain TEXT, with real matching FKs.
  await pool.query(`CREATE TABLE shops (id TEXT PRIMARY KEY, name TEXT NOT NULL,
      is_internal_test_shop BOOLEAN NOT NULL DEFAULT FALSE, onboarded BOOLEAN DEFAULT TRUE,
      phone TEXT, address TEXT, city TEXT, state TEXT, zip TEXT);
    CREATE TABLE customers (id TEXT PRIMARY KEY, shop_id TEXT REFERENCES shops(id), name TEXT, phone TEXT);
    CREATE TABLE users (id ${mode.id} PRIMARY KEY, shop_id TEXT REFERENCES shops(id),
      customer_id TEXT REFERENCES customers(id), name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      phone TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL,
      revoke_all_before ${mode.cutoff}, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE password_reset_tokens (id TEXT PRIMARY KEY, user_id ${mode.id} REFERENCES users(id),
      token TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used SMALLINT NOT NULL DEFAULT 0);
    CREATE TABLE revoked_tokens (id TEXT PRIMARY KEY, token_jti TEXT UNIQUE,
      user_id ${mode.id} REFERENCES users(id), revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE vehicles (id TEXT PRIMARY KEY, year INTEGER, make TEXT, model TEXT, color TEXT);
    CREATE TABLE repair_orders (id TEXT PRIMARY KEY, shop_id TEXT REFERENCES shops(id),
      customer_id TEXT REFERENCES customers(id), vehicle_id TEXT REFERENCES vehicles(id),
      ro_number TEXT UNIQUE, status TEXT DEFAULT 'intake', created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE waitlist (id SERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE,
      source TEXT DEFAULT 'landing', created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE mutation_audit (sequence BIGSERIAL PRIMARY KEY, user_id TEXT, operation TEXT,
      before_us TEXT, after_us TEXT, observed_us TEXT);
    CREATE TABLE fail_mutation (user_id ${mode.id} PRIMARY KEY REFERENCES users(id));
    CREATE FUNCTION record_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO mutation_audit(user_id, operation, before_us, after_us, observed_us)
      VALUES (COALESCE(NEW.id, OLD.id)::text, TG_OP,
        (EXTRACT(EPOCH FROM OLD.revoke_all_before::timestamptz)*1000000)::bigint::text,
        (EXTRACT(EPOCH FROM NEW.revoke_all_before::timestamptz)*1000000)::bigint::text,
        (EXTRACT(EPOCH FROM clock_timestamp())*1000000)::bigint::text);
      RETURN COALESCE(NEW, OLD);
    END $$;
    CREATE TRIGGER mutation_audit AFTER INSERT OR UPDATE OR DELETE ON users
      FOR EACH ROW EXECUTE FUNCTION record_mutation();
    CREATE FUNCTION fail_account_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS (SELECT 1 FROM fail_mutation WHERE user_id = NEW.id) THEN
        RAISE EXCEPTION 'synthetic deferred failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER fail_account_commit AFTER UPDATE ON users
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_account_commit();`);
}

function startWorker({ schema, index, preload, secret, children, allowedPorts }) {
  const applicationName = `a1_${schema.slice('a1_integration_'.length)}_${index}`;
  const child = fork(path.join(__dirname, 'a1Integration.worker.js'), [schema, applicationName], {
    cwd: path.resolve(__dirname, '..'), execPath: process.execPath, execArgv: [],
    env: { NODE_ENV: 'test', NODE_OPTIONS: `--require=${preload}`,
      A1_ACCOUNT_MUTATION_TEST_DATABASE_URL: endpoint, DATABASE_URL: endpoint,
      PGSSLMODE: 'disable', JWT_SECRET: secret },
    // Never forward raw child logs, credentials, response bodies or SQL parameters.
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json',
  });
  const state = { child, applicationName, port: null, outputBytes: 0, pending: new Map(),
    sequence: 0, stopping: false, fatal: false };
  children.push(state); // Own even startup failures so finally always reaps them.
  state.exit = new Promise(resolve => child.once('exit', (code, signal) => {
    state.terminal = { code, signal }; resolve(state.terminal);
    for (const { reject, timer } of state.pending.values()) {
      clearTimeout(timer); reject(Error('A1 owned worker exited before result'));
    }
    state.pending.clear();
  }));
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.once('error', () => { state.fatal = true; readyReject(Error('A1 owned worker launch failed')); });
  child.once('exit', () => readyReject(Error('A1 owned worker exited before readiness')));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    state.outputBytes += chunk.length;
    if (state.outputBytes > 65536) { state.fatal = true; child.kill('SIGTERM'); }
  });
  child.on('message', message => {
    if (!message || Buffer.byteLength(JSON.stringify(message)) > 32768) {
      state.fatal = true; readyReject(Error('A1 unsafe IPC result')); return;
    }
    if (message.type === 'ready' && Number.isInteger(message.port) && message.port > 0 && message.port <= 65535
        && message.pid === child.pid && state.port === null) {
      state.port = message.port; allowedPorts.add(message.port); readyResolve(state); return;
    }
    if (message.type === 'fatal') { state.fatal = true; readyReject(Error('A1 worker startup/containment failure')); return; }
    if (message.type !== 'result' || !state.pending.has(message.id)) {
      state.fatal = true; return;
    }
    const { resolve, reject, timer } = state.pending.get(message.id);
    state.pending.delete(message.id); clearTimeout(timer);
    if (message.ok !== true) reject(Error('A1 worker command failed (details withheld)'));
    else resolve(message.value);
  });
  state.command = (op, args = {}) => new Promise((resolve, reject) => {
    const id = ++state.sequence;
    const timer = setTimeout(() => {
      state.pending.delete(id); reject(Error('A1 worker IPC deadline exceeded'));
    }, 10000);
    state.pending.set(id, { resolve, reject, timer });
    child.send({ id, op, ...args }, error => {
      if (error && state.pending.has(id)) {
        clearTimeout(timer); state.pending.delete(id); reject(Error('A1 worker IPC send failed'));
      }
    });
  });
  return bounded(ready, 'worker readiness');
}

function request(worker, method, route, body, token, requestId) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port: worker.port, method, path: route, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(requestId ? { 'x-a1-request': requestId } : {}) } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        text += chunk;
        if (text.length > 131072) res.destroy(Error('A1 response too large'));
      });
      res.on('error', () => reject(Error('A1 bounded HTTP response failed')));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch { reject(Error('A1 HTTP response was not JSON')); }
      });
    });
    req.setTimeout(18000, () => req.destroy(Error('A1 HTTP deadline exceeded')));
    req.on('error', () => reject(Error('A1 loopback HTTP request failed')));
    req.end(data);
  });
}

async function withIntegration(t, mode, run) {
  const preload = preflight();
  const savedEnv = process.env;
  const schema = `a1_integration_${randomUUID().replaceAll('-', '')}`;
  const secret = randomUUID() + randomUUID();
  const children = [], allowedPorts = new Set([55459]), guards = [];
  let admin, pool, created = false;
  const forbidden = () => { throw Error('A1 controller external effect forbidden'); };
  const mock = (obj, key, fn) => guards.push(t.mock.method(obj, key, fn));
  try {
    process.env = { NODE_ENV: 'test', NODE_OPTIONS: `--require=${preload}`, PGSSLMODE: 'disable' };
    const { Pool } = require('pg');
    const bcrypt = require('bcryptjs');
    mock(global, 'fetch', forbidden);
    mock(require('node:https'), 'request', forbidden);
    mock(require('node:tls'), 'connect', forbidden);
    const net = require('node:net'), connect = net.Socket.prototype.connect;
    mock(net.Socket.prototype, 'connect', function (...args) {
      const options = (Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args))[0];
      if (options.path || options.host !== '127.0.0.1' || !allowedPorts.has(Number(options.port))) return forbidden();
      return connect.apply(this, args); // Preserve the injected outer containment.
    });
    admin = new Pool(config('pg_catalog', 'a1_0'));
    const identity = (await admin.query(`SELECT current_database() AS db, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()`)).rows[0];
    assert.deepEqual(identity, { db: 'revv_public_intake_test', role: 'revv_panel', host: '127.0.0.1',
      port: 55459, owner: 'revv_panel' });
    await admin.query(`CREATE SCHEMA "${schema}"`); created = true;
    pool = new Pool(config(schema, 'a1_1'));
    await createSchema(pool, mode);
    const shops = [randomUUID(), randomUUID()];
    await pool.query('INSERT INTO shops(id,name) VALUES ($1,$3),($2,$3)', [...shops, 'Synthetic integration shop']);
    const ros = [];
    for (const shop of shops) {
      const ro = { id: randomUUID(), shop_id: shop, customer_id: randomUUID(), vehicle_id: randomUUID() };
      await pool.query("INSERT INTO customers VALUES ($1,$2,'Synthetic customer','5550100003')", [ro.customer_id, shop]);
      await pool.query("INSERT INTO vehicles VALUES ($1,2020,'Synthetic','Fixture','Blue')", [ro.vehicle_id]);
      await pool.query('INSERT INTO repair_orders(id,shop_id,customer_id,vehicle_id,ro_number) VALUES ($1,$2,$3,$4,$5)',
        [ro.id, shop, ro.customer_id, ro.vehicle_id, `A1-${ro.id}`]);
      ros.push(ro);
    }
    const hash = await bcrypt.hash(password, 10);
    async function user(role, shop = shops[0], id = randomUUID()) {
      assert.match(id, uuidPattern);
      const row = { id, role, shop_id: shop, email: `${randomUUID()}@example.test`,
        customer_id: role.toLowerCase() === 'customer' ? ros.find(ro => ro.shop_id === shop).customer_id : null };
      await pool.query(`INSERT INTO users(id,role,shop_id,email,customer_id,name,password_hash)
        VALUES ($1,$2,$3,$4,$5,'Synthetic account',$6)`, [id, role, shop, row.email, row.customer_id, hash]);
      return row;
    }
    const workers = [];
    for (const index of [2, 3]) workers.push(await startWorker({ schema, index, preload, secret, children, allowedPorts }));
    assert.notEqual(workers[0].child.pid, workers[1].child.pid, 'Two independent application processes');
    const login = async (worker, row, credential = password) => {
      const response = await request(worker, 'POST', '/api/auth/login', { email: row.email, password: credential });
      assert.equal(response.status, 200, 'Real login');
      assert.equal(typeof response.body.token, 'string');
      return response.body.token; // Never use token/body as an assertion diagnostic.
    };
    const snapshot = async id => (await pool.query('SELECT to_jsonb(u) AS row FROM users u WHERE id=$1', [id])).rows[0]?.row;
    const writes = async id => Number((await pool.query('SELECT count(*) AS n FROM mutation_audit WHERE user_id=$1', [id])).rows[0].n);
    const cutoff = async id => (await pool.query(`SELECT
      to_char(revoke_all_before::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS text,
      (EXTRACT(EPOCH FROM revoke_all_before::timestamptz)*1000000)::bigint::text AS us,
      (EXTRACT(EPOCH FROM clock_timestamp())*1000000)::bigint::text AS now FROM users WHERE id=$1`, [id])).rows[0];
    async function unchanged(row, before, count) {
      const after = await snapshot(row.id);
      assert.equal(JSON.stringify(after) === JSON.stringify(before), true, 'Protected account unchanged');
      assert.equal(await writes(row.id), count, 'No committed writes');
      assert.equal(await bcrypt.compare(password, after.password_hash), true, 'Original password intact');
    }
    async function sessions(worker, token, expected, shop = shops[0]) {
      for (const route of ['/api/auth/me', '/api/ros']) {
        const response = await request(worker, 'GET', route, undefined, token);
        assert.equal(response.status, expected, `Actual ${route}`);
        if (expected === 200 && route === '/api/ros') {
          assert.deepEqual(response.body.ros.map(ro => ({ id: ro.id, shop_id: ro.shop_id,
            customer_id: ro.customer_id, vehicle_id: ro.vehicle_id })), ros.filter(ro => ro.shop_id === shop));
        }
      }
    }
    // Poll observed PG lock state, never sleep to manufacture a race. The second
    // request is dispatched only after the first is demonstrably blocked.
    async function waitForLock(worker, blockerPid) {
      const deadline = process.hrtime.bigint() + 8000000000n;
      while (process.hrtime.bigint() < deadline) {
        const { rows } = await pool.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers
          FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1
          AND state='active' AND wait_event_type='Lock'`, [worker.applicationName]);
        const held = rows.find(row => row.blockers.includes(blockerPid) && /FOR UPDATE/i.test(row.query));
        if (held) return held.pid;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.fail('Ordered PostgreSQL row-lock barrier was not observed');
    }
    async function ordered(row, first, second, verify) {
      const blocker = await pool.connect();
      const pending = [];
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [row.id]);
        const launch = fn => { const promise = fn(); promise.catch(() => {}); pending.push(promise); };
        launch(first);
        const firstPid = await waitForLock(workers[0], blocker.processID);
        launch(second);
        // PG may queue B behind A's tuple lock instead of directly behind blocker.
        await waitForEitherLock(workers[1], [blocker.processID, firstPid]);
        const releaseUs = (await pool.query('SELECT (EXTRACT(EPOCH FROM clock_timestamp())*1000000)::bigint::text AS us')).rows[0].us;
        await blocker.query('COMMIT');
        const responses = await bounded(Promise.all(pending), 'ordered HTTP results', 20000);
        await verify(responses, releaseUs);
      } finally {
        await blocker.query('ROLLBACK'); blocker.release();
        await Promise.allSettled(pending);
      }
    }
    async function waitForEitherLock(worker, blockers) {
      const deadline = process.hrtime.bigint() + 8000000000n;
      while (process.hrtime.bigint() < deadline) {
        const { rows } = await pool.query(`SELECT pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
          WHERE datname=current_database() AND application_name=$1 AND state='active'
          AND wait_event_type='Lock' AND query ILIKE '%FOR UPDATE%'`, [worker.applicationName]);
        if (rows.some(row => row.blockers.some(pid => blockers.includes(pid)))) return;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.fail('Second application did not reach the ordered PG barrier');
    }
    await run({ mode, pool, workers, shops, ros, user, login, request, snapshot, writes, cutoff,
      unchanged, sessions, ordered, claims: token => require('jsonwebtoken').verify(token, secret) });
    for (const worker of workers) {
      const result = await worker.command('health');
      assert.deepEqual(result, { forbidden: 0, autoprovUnset: true, dotenvLoaded: false });
      assert.equal(worker.fatal, false, 'No worker lifecycle/IPC failure');
      assert.equal(worker.outputBytes, 0, 'No raw child logs');
    }
  } finally {
    const failures = [];
    for (const worker of children) {
      worker.stopping = true;
      try {
        if (!worker.terminal) { await worker.command('stop'); await bounded(worker.exit, 'owned child exit'); }
        assert.deepEqual(worker.terminal, { code: 0, signal: null }, 'Owned child clean shutdown');
      } catch {
        failures.push('owned child cleanup failed');
        if (!worker.terminal) {
          worker.child.kill('SIGKILL'); // Only our exact ChildProcess, never PID scans/groups.
          try { await bounded(worker.exit, 'owned child reap'); } catch { failures.push('owned child reap failed'); }
        }
      }
    }
    try { if (pool) await pool.end(); } catch { failures.push('fixture pool cleanup failed'); }
    try {
      if (created) {
        // Only a schema successfully created by this invocation can be removed.
        assert.match(schema, schemaPattern);
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        assert.equal((await admin.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount, 0);
      }
    } catch { failures.push('owned schema cleanup failed'); }
    try { if (admin) await admin.end(); } catch { failures.push('admin pool cleanup failed'); }
    for (const guard of guards.reverse()) guard.mock.restore();
    process.env = savedEnv;
    assert.deepEqual(failures, [], 'Cleanup must be verified, never silently ignored');
  }
}

module.exports = { withIntegration, endpoint, password, nextPassword, modes, config, preflight,
  schemaPattern, uuidPattern, bounded };
