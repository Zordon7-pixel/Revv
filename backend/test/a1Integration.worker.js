'use strict';
// One independent application instance per process. No app.js/initDb/migrations.
// IPC returns only bounded readiness, synthetic issuer material and observations;
// never forward app logs, SQL, hashes, submitted bodies or exception details.
const assert = require('node:assert/strict');
const Module = require('node:module');
const { AsyncLocalStorage } = require('node:async_hooks');
const { config, preflight, schemaPattern, uuidPattern, bounded } = require('./a1Integration.fixture');

let server, pool, closing = false, forbiddenCount = 0;
const context = new AsyncLocalStorage(), observations = new Map();
for (const method of ['log', 'info', 'warn', 'error', 'debug']) console[method] = () => {};
function send(message) {
  if (!process.connected) return;
  if (Buffer.byteLength(JSON.stringify(message)) > 32768) throw Error('A1 IPC bound exceeded');
  process.send(message);
}
function forbidden() { forbiddenCount++; throw Error('A1 worker effect forbidden'); }
async function stop(code = 0) {
  if (closing) return;
  closing = true;
  const force = setTimeout(() => process.exit(1), 5000);
  try {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (pool) await pool.end();
    clearTimeout(force); process.exit(code);
  } catch { process.exit(1); }
}
function fatal() { send({ type: 'fatal' }); void stop(1); }
process.once('disconnect', () => void stop());
process.once('SIGTERM', () => void stop());
process.once('uncaughtException', fatal);
process.once('unhandledRejection', fatal);
// Also bound an orphan whose IPC remains open after controller malfunction.
setTimeout(fatal, 240000).unref();

async function main() {
  preflight();
  assert.equal(typeof process.send, 'function', 'Owned controller IPC required');
  const [schema, applicationName] = process.argv.slice(2);
  assert.match(schema, schemaPattern);
  assert.match(applicationName, new RegExp(`^a1_${schema.slice('a1_integration_'.length)}_[23]$`));
  assert.equal(process.env.REVV_SMS_AUTOPROVISION, undefined);
  assert.equal(process.env.MASTER_PASSWORD, undefined);
  const load = Module._load;
  Module._load = function (id, ...args) {
    if (id === 'dotenv' || id === 'dotenv/config') return { config: () => ({ parsed: {} }) };
    return load.call(this, id, ...args);
  };
  const net = require('node:net'), connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = (Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args))[0];
    if (options.path || options.host !== '127.0.0.1' || Number(options.port) !== 55459) return forbidden();
    return connect.apply(this, args);
  };
  for (const name of ['node:https', 'node:http']) {
    const transport = require(name);
    transport.request = forbidden; transport.get = forbidden;
  }
  require('node:tls').connect = forbidden;
  require('node:dgram').createSocket = forbidden;
  const cp = require('node:child_process');
  for (const method of ['exec', 'execFile', 'spawn', 'fork', 'execSync', 'execFileSync', 'spawnSync']) cp[method] = forbidden;
  // Exercise the REAL notification policy and delivery boundary, but every fetch
  // throws before transport. Expected synthetic prospect probes are counted apart
  // from any unexpected external effect, which fails the final health assertion.
  process.env.DISCORD_WEBHOOK_URL = 'https://a1-notification.invalid';
  global.fetch = function (url) {
    const observation = context.getStore();
    if (url === 'https://a1-notification.invalid' && observation?.notificationStarted) {
      observation.attempts++;
      throw Error('A1 synthetic notification transport denied');
    }
    return forbidden();
  };
  const pg = require('pg');
  pool = new pg.Pool(config(schema, applicationName));
  const cache = (id, exports) => {
    const filename = require.resolve(id);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
  };
  // Replace connection construction only. SQL, transactions, clocks, issuer,
  // verifier, role policy and mounted route handlers all execute actual source.
  cache('pg', { ...pg, Pool: class { constructor() { return pool; } } });
  cache('../src/services/mailer', { sendMail: forbidden });
  cache('../src/services/email', { sendEmail: forbidden });
  cache('../src/services/sms', { sendSMS: forbidden, sendStaffSMS: forbidden, isConfiguredForShop: forbidden });
  cache('../src/services/stripe', { getStripeClient: forbidden });
  cache('../src/services/openai', { getOpenAI: forbidden, aiModel: forbidden, completionText: forbidden });
  const db = require('../src/db');
  assert.equal(db.pool, pool);
  const discord = require('../src/utils/discord');
  const identify = discord.prospectIdentity, notify = discord.sendProspectDiscordEmbed;
  discord.prospectIdentity = (req, res, next) => identify(req, res, () => {
    const observation = context.getStore();
    if (observation) {
      observation.identity = req.prospectUserId === undefined ? 'anonymous' : req.prospectUserId;
      observation.unavailable = req.prospectIdentityUnavailable === true;
      observation.role = req.user?.role ?? null;
      observation.shop = req.user?.shop_id ?? null;
    }
    next();
  });
  discord.sendProspectDiscordEmbed = (...args) => {
    const observation = context.getStore();
    assert.ok(observation, 'Prospect calls must have a bounded observation');
    observation.notificationStarted = true;
    observation.notification = notify(...args).then(result => {
      observation.reason = result?.reason ?? null;
      observation.suppressed = result?.suppressed === true;
    });
    return observation.notification;
  };
  const express = require('express'), app = express();
  app.use(express.json({ limit: '16kb' }));
  app.use((req, res, next) => {
    const id = req.headers['x-a1-request'];
    if (id === undefined) return next();
    if (!uuidPattern.test(id) || observations.size >= 64 || observations.has(id)) return res.status(400).json({ error: 'Invalid observation' });
    const observation = { identity: 'anonymous', unavailable: false, role: null, shop: null,
      notificationStarted: false, attempts: 0, suppressed: false, reason: null };
    observations.set(id, observation);
    context.run(observation, next);
  });
  app.use('/api/users', require('../src/routes/users'));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/ros', require('../src/routes/ros'));
  app.use('/api/leads', require('../src/routes/leads'));
  app.use('/api/waitlist', require('../src/routes/waitlist'));
  app.use((error, _req, res, _next) => res.status(error.status === 400 ? 400 : 500).json({ error: 'Invalid HTTP request' }));
  server = require('node:http').createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
  });
  await pool.query('SELECT 1 FROM waitlist LIMIT 0');
  send({ type: 'ready', pid: process.pid, port: server.address().port });
  process.on('message', async message => {
    if (!message || Buffer.byteLength(JSON.stringify(message)) > 4096 || !Number.isSafeInteger(message.id)) return fatal();
    try {
      let value;
      if (message.op === 'health') {
        value = { forbidden: forbiddenCount, autoprovUnset: process.env.REVV_SMS_AUTOPROVISION === undefined,
          dotenvLoaded: Object.keys(require.cache).some(file => /[/\\]node_modules[/\\]dotenv[/\\]/.test(file)) };
      } else if (message.op === 'issueLegacyCustomer') {
        assert.match(message.userId, uuidPattern);
        const user = await db.dbGet('SELECT id,role,shop_id,customer_id FROM users WHERE id=$1', [message.userId]);
        assert.equal(user?.role.toLowerCase(), 'customer');
        value = await require('../src/middleware/auth').issueSessionToken(user);
      } else if (message.op === 'observation') {
        assert.match(message.requestId, uuidPattern);
        const observation = observations.get(message.requestId);
        assert.ok(observation);
        await bounded(observation.notification, 'notification completion');
        const { identity, unavailable, role, shop, attempts, suppressed, reason, notificationStarted } = observation;
        value = { identity, unavailable, role, shop, attempts, suppressed, reason, notificationStarted };
        observations.delete(message.requestId);
      } else if (message.op === 'stop') {
        // Flush the acknowledgement before exit; otherwise fast teardown can
        // look like a failed pending command to the controller.
        process.send({ type: 'result', id: message.id, ok: true, value: null }, () => void stop());
        return;
      } else throw Error('Unknown command');
      send({ type: 'result', id: message.id, ok: true, value });
    } catch { send({ type: 'result', id: message.id, ok: false }); }
  });
}
main().catch(fatal);
