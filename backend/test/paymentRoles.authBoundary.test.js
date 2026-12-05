'use strict';
// Install egress denial BEFORE loading any application or third-party dependency.
const denyEgress = () => { throw new Error('Test forbids network egress'); };
for (const name of ['node:http', 'node:https']) {
  const transport = require(name);
  transport.request = transport.get = denyEgress;
}
require('node:net').Socket.prototype.connect = denyEgress;
require('node:tls').connect = denyEgress;
require('node:dgram').Socket.prototype.send = denyEgress;
require('node:dns').lookup = require('node:dns').resolve = denyEgress;
global.fetch = denyEgress;
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (/^(dotenv|pg|twilio|nodemailer|openai)(\/|$)/.test(name)) throw Error(`Forbidden dependency: ${name}`);
  return originalLoad.call(this, name, ...args);
};

const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const { Readable, Writable } = require('node:stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const Stripe = require('stripe');
const secret = 'synthetic-role-boundary-jwt-only';
process.env.JWT_SECRET = secret;
const now = () => Math.floor(Date.now() / 1000);
const roles = ['owner', 'admin', 'assistant', 'staff', 'employee', 'technician', 'customer', 'superadmin', 'unknown'];
let accounts, revoked, linkedCustomer, calls, queries, dbFailure, shopPolicies;
const ro = { id: 'ro-a', shop_id: 'shop-a', customer_id: 'customer-a', vehicle_id: 'vehicle-a', ro_number: 'TEST-1', status: 'repair', payment_status: 'unpaid', total: 100 };
const effects = () => ({ reservation: 0, provider: 0, history: 0, audit: 0, mail: 0, notification: 0, writes: 0, settlement: 0, billing: 0 });
const account = (role, overrides = {}) => ({ id: `user-${role}`, role, shop_id: 'shop-a', customer_id: role === 'customer' ? 'customer-a' : null, revoke_all_before: null, ...overrides });
function claims(role = 'owner', overrides = {}) {
  const row = account(role);
  return { id: row.id, role, shop_id: row.shop_id, customer_id: row.customer_id, jti: `jti-${role}`, iat: now() - 10, exp: now() + 3600, ...overrides };
}
function token(role = 'owner', overrides = {}, options = {}) {
  const payload = Object.fromEntries(Object.entries(claims(role, overrides)).filter(([, value]) => value !== undefined));
  return jwt.sign(payload, secret, options);
}
function mock(relative, exports) {
  const id = require.resolve(relative);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const db = {
  async dbGet(sql, params = []) {
    queries.push({ sql, params });
    if (dbFailure) throw Error('synthetic database unavailable');
    if (/FROM users WHERE id = \$1/.test(sql)) {
      const row = accounts.get(params[0]);
      if (!row) return null;
      // Model the SQL projection, including SQL cast errors (never optional-column fallback).
      if (row.revoke_all_before === 'invalid') throw Object.assign(Error('invalid timestamp'), { code: '22007' });
      return { ...row, now_us: String(BigInt(Date.now()) * 1000n),
        cutoff_us: row.revoke_all_before == null ? null : String(BigInt(Date.parse(row.revoke_all_before)) * 1000n) };
    }
    if (/FROM revoked_tokens/.test(sql)) return revoked.has(params[0]) ? { id: 'revocation' } : null;
    if (/FROM customers WHERE id = \$1 AND shop_id = \$2/.test(sql)) {
      return linkedCustomer && params[0] === 'customer-a' && params[1] === 'shop-a' ? { id: 'customer-a' } : null;
    }
    if (/FROM portal_tokens/.test(sql)) return ['valid-track', 'expired-track'].includes(params[0])
      ? { id: 'portal-a', ro_id: ro.id, shop_id: ro.shop_id, expires_at: params[0] === 'expired-track' ? '2000-01-01' : '2099-01-01' } : null;
    if (/FROM estimate_approval_links/.test(sql)) return params[0] === 'valid-approval' ? { token: params[0], ro_id: ro.id, shop_id: ro.shop_id } : null;
    if (/FROM repair_orders/.test(sql)) {
      if (/shop_id = \$2/.test(sql)) return params[0] === ro.id && params[1] === ro.shop_id ? { ...ro } : null;
      return params[0] === ro.id ? { ...ro } : null;
    }
    if (/FROM ro_ratings/.test(sql)) return null;
    if (/FROM shops WHERE id = \$1/.test(sql)) return params[0] === 'shop-a' ? { name: 'Synthetic shop' } : null;
    if (/FROM customers WHERE id = \$1/.test(sql)) return { id: 'customer-a', name: 'Synthetic customer' };
    if (/FROM vehicles WHERE id = \$1/.test(sql)) return { id: 'vehicle-a', make: 'Synthetic' };
    throw Error(`Unexpected dbGet: ${sql}`);
  },
  async dbAll(sql, params = []) {
    queries.push({ sql, params });
    if (sql === 'SELECT id::text AS id, is_internal_test_shop FROM shops WHERE id::text = $1') {
      return shopPolicies.has(params[0])
        ? [{ id: params[0], is_internal_test_shop: shopPolicies.get(params[0]) }] : [];
    }
    if (/FROM repair_orders ro/.test(sql)) {
      assert.match(sql, /ro.customer_id = \$1 AND ro.shop_id = \$2/);
      assert.deepEqual(params, ['customer-a', 'shop-a']);
      return [{ ...ro }];
    }
    if (/FROM parts_orders|FROM ro_photos|FROM job_status_log|FROM ro_payments|FROM users/.test(sql)) return [];
    throw Error(`Unexpected dbAll: ${sql}`);
  },
  async dbRun() { calls.writes++; },
  pool: {},
};
mock('../src/db', db);
class PaymentError extends Error { constructor(message, status) { super(message); this.status = status; } }
function scoped(input) {
  if (input.roId !== ro.id || input.shopId !== ro.shop_id) throw new PaymentError('Repair order not found', 404);
}
mock('../src/services/paymentReservations', {
  PaymentError,
  async reservePayment(input) { scoped(input); calls.reservation++; return { ro: { ...ro }, amountCents: 10000, remainingCents: 10000, idempotencyKey: 'synthetic' }; },
  metadataFor: () => ({ synthetic: true }),
  async recordProviderResult() { calls.history++; },
  async reconcileReservations(input) { scoped(input); calls.reservation++; calls.audit++; return { reconciled: true }; },
  async settlePaymentEvent(event) { assert.equal(event.id, 'evt_synthetic'); calls.settlement++; return null; },
  async withLockedRo(id, shop, action) { scoped({ roId: id, shopId: shop }); return action({ query: async () => ({ rows: [] }) }, ro); },
  async getPaymentBalance() { return { remainingCents: 10000, availableCents: 10000, occupiedCents: 0, hasOpenPayments: false }; },
});
// Stripe's real signature verifier is local cryptography; provider creation stays mocked.
const stripe = new Stripe('sk_test_synthetic_no_network');
const webhookSecret = 'whsec_synthetic_boundary_only';
mock('../src/services/stripe', {
  getStripeClient() { calls.provider++; return {}; },
  async createPaymentIntent() { calls.provider++; return { id: 'pi_synthetic', client_secret: 'synthetic-client-secret' }; },
  constructWebhookEvent(body, signature) { return stripe.webhooks.constructEvent(body, signature, webhookSecret); },
});
mock('../src/services/customerBilling', {
  async createPaymentCheckoutLinkForRo(input) { scoped(input); calls.billing++; calls.provider++; return { ok: true, url: '/synthetic-checkout', amountCents: 10000 }; },
  async sendClosedPaidInvoiceEmail() { calls.mail++; },
  async ensureTrackingToken() { calls.writes++; return 'synthetic-track'; },
});
mock('../src/services/roMoney', { getRoMoneySummary: async () => ({ totalCents: 10000 }), getPaidCents: async () => 0 });
mock('../src/services/notifications', { createNotification: async () => { calls.notification++; } });
mock('../src/services/mailer', { sendMail: async () => { calls.mail++; } });
mock('../src/services/emailTemplates', { paymentConfirmationEmail: () => ({ subject: 'Synthetic', html: '' }) });
mock('../src/services/customerConsent', { hasConfirmedSmsConsent: () => false });
mock('../src/services/partsDelivery', { ensureDelivery: async () => {}, customerPart: p => p, summarize: () => ({}) });
mock('../src/services/mediaStorage', { discardUploadedMedia: async () => {}, persistUploadedFile: async () => {} });
// Only panel-specific dispatch is mocked; legacy approval router/token lookup executes normally.
mock('../src/services/panelEstimatorApproval', {
  panelPublicHandler: () => (_req, _res, next) => next(),
  noStore: (_req, _res, next) => next(),
  publicRequestError: () => (err, _req, _res, next) => next(err),
  publicError: (res) => res.status(500).json({ error: 'synthetic failure' }),
});
const auth = require('../src/middleware/auth');
const app = express();
app.use('/api/payments/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());
app.use('/api/payments', require('../src/routes/payments'));
app.use('/api/portal', require('../src/routes/portal'));
app.use('/api/approval', require('../src/routes/approval'));
const staff = express.Router();
staff.use(auth);
staff.all('/probe', (req, res) => res.json({ user: req.user }));
// Same route names on another mounted router must never inherit portal access.
staff.get(['/my-ros', '/shop'], (req, res) => res.json({ leaked: true }));
app.use('/api/staff', staff);
app.use('/spoof/api/portal', require('../src/routes/portal'));
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((_err, _req, res, _next) => res.status(500).json({ error: 'Unexpected test failure' }));

function request(url, { method = 'GET', bearer, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = Readable.from(data.length ? [data] : []);
    Object.assign(req, { method, url, headers: { host: 'localhost', 'content-length': String(data.length), 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers }, socket: { remoteAddress: '127.0.0.1' } });
    req.connection = req.socket;
    const chunks = [];
    const res = new Writable({ write(chunk, _encoding, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      Writable.prototype.end.call(res);
    };
    res.statusCode = 200;
    const responseHeaders = {};
    res.setHeader = (name, value) => { responseHeaders[name.toLowerCase()] = value; };
    res.getHeader = name => responseHeaders[name.toLowerCase()];
    res.removeHeader = name => { delete responseHeaders[name.toLowerCase()]; };
    res.on('finish', () => {
      const text = Buffer.concat(chunks).toString();
      resolve({ status: res.statusCode, text, body: text ? JSON.parse(text) : null });
    });
    res.on('error', reject);
    app.handle(req, res, reject);
  });
}
beforeEach(() => {
  accounts = new Map(roles.map(role => [account(role).id, account(role)]));
  accounts.set('support-actor', account('superadmin', { id: 'support-actor', shop_id: null }));
  revoked = new Set(); linkedCustomer = true; calls = effects(); queries = []; dbFailure = false;
  shopPolicies = new Map([['shop-a', false], ['shop-b', false]]);
});
for (const policy of ['flagged', 'missing']) test(`payment link refuses ${policy} persisted shop policy`, async () => {
  if (policy === 'flagged') shopPolicies.set('shop-a', true);
  else shopPolicies.delete('shop-a');
  const result = await request('/api/payments/link/ro-a', { method: 'POST', bearer: token(),
    body: { shop_id: 'shop-b', is_internal_test_shop: false } });
  assert.equal(result.status, policy === 'flagged' ? 409 : 503, result.text);
  assert.equal(result.body.reason, policy === 'flagged' ? 'INTERNAL_TEST_SHOP' : 'SHOP_POLICY_UNAVAILABLE');
  assert.equal(result.body.suppressed, true);
  assert.deepEqual(calls, effects());
  assert.ok(queries.every(q => /FROM users|FROM revoked_tokens|FROM shops/.test(q.sql)));
});
const writes = ['/intent', '/create-intent', '/link/ro-a', '/reconcile/ro-a'];
for (const role of [...roles, 'constructor', '__proto__', 'toString']) {
  for (const route of writes) test(`${role} POST payments${route}`, async () => {
    const result = await request(`/api/payments${route}`, { method: 'POST', bearer: token(role), body: { ro_id: ro.id, roId: ro.id } });
    const allowed = ['owner', 'admin'].includes(role);
    assert.equal(result.status, allowed ? 200 : ['unknown', 'constructor', '__proto__', 'toString'].includes(role) ? 401 : 403, result.text);
    if (!allowed) { assert.deepEqual(calls, effects()); assert.ok(queries.every(q => /FROM users|FROM revoked_tokens/.test(q.sql))); }
    else if (route.startsWith('/reconcile')) assert.equal(calls.audit, 1);
    else assert.ok(calls.provider > 0);
  });
}
for (const role of ['owner', 'admin']) for (const route of writes) test(`${role} cross-shop ${route} is 404`, async () => {
  accounts.set(`user-${role}`, account(role, { shop_id: 'shop-b' }));
  const result = await request(`/api/payments${route}`, { method: 'POST', bearer: token(role, { shop_id: 'shop-b' }), body: { ro_id: ro.id } });
  assert.equal(result.status, 404, result.text);
  assert.deepEqual({ ...calls, provider: 0 }, effects());
  assert.doesNotMatch(result.text, /TEST-1|shop-a|customer-a/);
  // Intent checks provider configuration before its existing tenant-scoped reservation service.
  assert.equal(calls.provider, ['/intent', '/create-intent'].includes(route) ? 1 : 0);
});
const invalidSessions = [
  ['missing id', () => token('owner', { id: undefined })],
  ['numeric id', () => token('owner', { id: 1 })],
  ['blank id', () => token('owner', { id: ' ' })],
  ['missing jti', () => token('owner', { jti: undefined })],
  ['object jti', () => token('owner', { jti: {} })],
  ['missing shop', () => token('owner', { shop_id: undefined })],
  ['null staff shop', () => token('owner', { shop_id: null })],
  ['missing role', () => token('owner', { role: undefined })],
  ['object customer link', () => token('owner', { customer_id: {} })],
  ['object role', () => token('owner', { role: {} })],
  ['missing expiry', () => token('owner', { exp: undefined })],
  ['expired', () => token('owner', { iat: now() - 100, exp: now() - 1 })],
  ['missing iat', () => token('owner', {}, { noTimestamp: true })],
  ['future iat', () => token('owner', { iat: now() + 30 })],
  ['fractional iat', () => token('owner', { iat: now() - 0.5 })],
  ['fractional exp', () => token('owner', { exp: now() + 300.5 })],
  ['expiry before issue', () => token('owner', { iat: now() - 1, exp: now() - 2 })],
  ['not active', () => token('owner', { nbf: now() + 60 })],
  ['bad signature', () => jwt.sign(claims(), 'wrong-synthetic-secret')],
  ['wrong algorithm', () => token('owner', {}, { algorithm: 'HS384' })],
  ['string payload', () => jwt.sign('owner', secret)],
  ['broken token', () => 'not.a.jwt'],
  ['individually revoked', () => { revoked.add('jti-owner'); return token(); }],
  ['revoke all', () => { accounts.get('user-owner').revoke_all_before = new Date().toISOString(); return token(); }],
  ['same-second revoke all', () => { accounts.get('user-owner').revoke_all_before = new Date(now() * 1000).toISOString(); return token('owner', { iat: now() }); }],
  ['invalid revoke cutoff', () => { accounts.get('user-owner').revoke_all_before = 'invalid'; return token(); }],
  ['deleted account', () => { accounts.delete('user-owner'); return token(); }],
  ['demoted account', () => { accounts.get('user-owner').role = 'staff'; return token(); }],
  ['changed tenant', () => { accounts.get('user-owner').shop_id = 'shop-b'; return token(); }],
  ['changed customer link', () => { accounts.get('user-owner').customer_id = 'customer-b'; return token(); }],
  ['database failure', () => { dbFailure = true; return token(); }],
  ['orphan impersonator claim', () => token('owner', { impersonated_by: 'support-actor' })],
  ['invalid impersonation marker', () => token('owner', { support_impersonation: 'true', impersonated_by: 'support-actor' })],
];
for (const [label, issue] of invalidSessions) test(`${label} rejects before every payment mutation`, async () => {
  const bearer = issue();
  for (const route of writes) {
    const result = await request(`/api/payments${route}`, { method: 'POST', bearer, body: { ro_id: ro.id } });
    assert.equal(result.status, ['database failure', 'invalid revoke cutoff'].includes(label) ? 503 : 401, `${route}: ${result.text}`);
    assert.deepEqual(calls, effects());
  }
});
for (const role of roles) test(`${role} staff route boundary and payment reads`, async () => {
  const bearer = token(role);
  for (const path of ['/api/staff/probe', '/api/payments/history/shop-a', '/api/payments/ro/ro-a']) {
    const result = await request(path, { bearer });
    assert.equal(result.status, role === 'unknown' ? 401 : role === 'customer' ? 403 : 200, result.text);
  }
  assert.deepEqual(calls, effects());
});
test('current account is re-read for an already-used token; safe req.user projection', async () => {
  accounts.get('user-owner').password_hash = 'must-not-leak';
  const bearer = token('owner', { password: 'must-not-leak', secret: 'must-not-leak', arbitrary: 'must-not-leak' });
  const first = await request('/api/staff/probe', { bearer });
  assert.equal(first.status, 200); assert.doesNotMatch(first.text, /must-not-leak|password|secret|arbitrary/);
  assert.deepEqual(Object.keys(first.body.user).sort(), ['id', 'role', 'shop_id', 'customer_id', 'jti', 'iat', 'exp'].sort());
  accounts.get('user-owner').role = 'staff';
  assert.equal((await request('/api/staff/probe', { bearer })).status, 401);
});
test('new session strictly after revoke-all is accepted; unrelated jti is not revoked', async () => {
  accounts.get('user-owner').revoke_all_before = new Date((now() - 20) * 1000).toISOString();
  revoked.add('unrelated');
  assert.equal((await request('/api/staff/probe', { bearer: token() })).status, 200);
});
test('superadmin without tenant retains staff authentication but no payment rights', async () => {
  accounts.get('user-superadmin').shop_id = null;
  const bearer = token('superadmin', { shop_id: null });
  assert.equal((await request('/api/staff/probe', { bearer })).status, 200);
  for (const route of writes) assert.equal((await request(`/api/payments${route}`, { method: 'POST', bearer })).status, 403);
  assert.deepEqual(calls, effects());
});
for (const role of ['owner', 'assistant', 'staff', 'customer']) test(`account-bound support impersonation of ${role}`, async () => {
  const bearer = token(role, { support_impersonation: true, impersonated_by: 'support-actor' });
  const path = role === 'customer' ? '/api/portal/my-ros' : '/api/staff/probe';
  assert.equal((await request(path, { bearer })).status, 200);
  accounts.get(`user-${role}`).shop_id = 'shop-b';
  assert.equal((await request(path, { bearer })).status, 401);
});
for (const change of ['deleted', 'demoted', 'revoked']) test(`support actor ${change} invalidates impersonation`, async () => {
  const bearer = token('owner', { support_impersonation: true, impersonated_by: 'support-actor' });
  if (change === 'deleted') accounts.delete('support-actor');
  if (change === 'demoted') accounts.get('support-actor').role = 'owner';
  if (change === 'revoked') accounts.get('support-actor').revoke_all_before = new Date().toISOString();
  assert.equal((await request('/api/staff/probe', { bearer })).status, 401);
});
for (const path of ['/my-ros', '/shop']) test(`linked customer GET portal${path}`, async () => {
  const result = await request(`/api/portal${path}?shop_id=shop-b&customer_id=customer-b`, { bearer: token('customer'), headers: { 'x-shop-id': 'shop-b' } });
  assert.equal(result.status, 200, result.text);
  assert.ok(queries.some(q => /FROM customers WHERE id = \$1 AND shop_id = \$2/.test(q.sql) && q.params[1] === 'shop-a'));
  assert.deepEqual(calls, effects());
});
for (const change of ['deleted-account', 'role', 'tenant', 'customer-link', 'missing-link', 'deleted-customer', 'revoked']) test(`customer ${change} invalidates both portal reads`, async () => {
  const bearer = token('customer');
  const user = accounts.get('user-customer');
  if (change === 'deleted-account') accounts.delete(user.id);
  if (change === 'role') user.role = 'staff';
  if (change === 'tenant') user.shop_id = 'shop-b';
  if (change === 'customer-link') user.customer_id = 'customer-b';
  if (change === 'missing-link') user.customer_id = null;
  if (change === 'deleted-customer') linkedCustomer = false;
  if (change === 'revoked') revoked.add('jti-customer');
  for (const path of ['/my-ros', '/shop']) assert.equal((await request(`/api/portal${path}`, { bearer })).status, 401);
  assert.deepEqual(calls, effects());
});
const spoofed = [
  ['POST', '/api/portal/my-ros'], ['HEAD', '/api/portal/my-ros'], ['HEAD', '/api/portal/shop'],
  ['GET', '/api/portal/my-ros/'], ['GET', '/api/portal/SHOP'], ['GET', '/api/portal/%73hop'],
  ['GET', '/api/portal/shop/extra'], ['GET', '/spoof/api/portal/shop'],
  ['GET', '/api/staff/shop'], ['GET', '/api/staff/my-ros'],
  ['POST', '/api/portal/magic-link/ro-a?path=/api/portal/shop'],
  ['POST', '/api/staff/probe?path=/api/portal/my-ros'],
];
for (const [method, path] of spoofed) test(`customer cannot spoof ${method} ${path}`, async () => {
  const result = await request(path, { method, bearer: token('customer'), body: { role: 'owner', path: '/api/portal/shop', method: 'GET' }, headers: { 'x-original-url': '/api/portal/shop', 'x-http-method-override': 'GET' } });
  assert.ok([403, 404].includes(result.status), `${result.status}: ${result.text}`);
  assert.deepEqual(calls, effects());
});
test('no authorization remains 401', async () => {
  assert.equal((await request('/api/staff/probe')).status, 401);
  assert.deepEqual(calls, effects());
});
for (const [path, status] of [['valid-track', 200], ['invalid-track', 404], ['expired-track', 410]]) test(`public tracking ${path} works without a session`, async () => {
  const result = await request(`/api/portal/track/${path}`);
  assert.equal(result.status, status, result.text);
  assert.ok(queries.every(q => !/FROM users|FROM revoked_tokens/.test(q.sql)));
  assert.deepEqual(calls, effects());
});
for (const [path, status] of [['valid-approval', 200], ['invalid-approval', 404]]) test(`public legacy approval ${path} works without a session`, async () => {
  const result = await request(`/api/approval/${path}`);
  assert.equal(result.status, status, result.text);
  assert.ok(queries.every(q => !/FROM users|FROM revoked_tokens/.test(q.sql)));
});
for (const mode of ['verified', 'invalid', 'missing']) test(`payment webhook ${mode} signature`, async () => {
  const body = JSON.stringify({ id: 'evt_synthetic', type: 'payment_intent.succeeded', data: { object: { id: 'pi_synthetic' } } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: mode === 'invalid' ? 'wrong-synthetic' : webhookSecret });
  const result = await request('/api/payments/webhook', { method: 'POST', body, headers: mode === 'missing' ? {} : { 'stripe-signature': signature } });
  assert.equal(result.status, mode === 'verified' ? 200 : 400, result.text);
  assert.deepEqual(calls, { ...effects(), settlement: mode === 'verified' ? 1 : 0 });
  assert.equal(queries.length, 0);
});

test('required role cannot be inherited from Object.prototype', async () => {
  const bearer = token('owner', { role: undefined });
  Object.defineProperty(Object.prototype, 'role', { value: 'owner', configurable: true, writable: true });
  try {
    assert.equal((await request('/api/staff/probe', { bearer })).status, 401);
    assert.deepEqual(calls, effects());
  } finally { delete Object.prototype.role; }
});
test('in-test egress denial blocks HTTP, sockets and fetch', () => {
  assert.throws(() => require('node:https').get('https://example.invalid'), /forbids network/);
  assert.throws(() => new (require('node:net').Socket)().connect(443, 'example.invalid'), /forbids network/);
  assert.throws(() => fetch('https://example.invalid'), /forbids network/);
});

for (const [stored, issued, allowed] of [['OWNER', 'owner', true], ['owner', 'OWNER', true], ['Admin', 'ADMIN', true], ['ASSISTANT', 'Assistant', false]]) {
  test(`known role case ${stored}/${issued} retains exact financial permission`, async () => {
    const role = stored.toLowerCase();
    accounts.get(`user-${role}`).role = stored;
    const bearer = token(role, { role: issued });
    assert.equal((await request('/api/staff/probe', { bearer })).body.user.role, role);
    for (const route of writes) {
      const response = await request(`/api/payments${route}`, { method: 'POST', bearer, body: { ro_id: ro.id } });
      assert.equal(response.status, allowed ? 200 : 403, response.text);
    }
    if (!allowed) assert.deepEqual(calls, effects());
  });
}
test('null-shop staff cannot reach financial side effects with matching account/token', async () => {
  accounts.get('user-owner').shop_id = null;
  const bearer = token('owner', { shop_id: null });
  for (const route of writes) assert.equal((await request(`/api/payments${route}`, { method: 'POST', bearer })).status, 403);
  assert.deepEqual(calls, effects());
});
