const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const test = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

// One synthetic DB clock sample also supplies the issuer-shaped claims.
const sessionNowUs = String(BigInt(Date.now()) * 1000n);
const sessionIat = Number(BigInt(sessionNowUs) / 1000000n);
const sessionClaims = () => ({ jti: require('node:crypto').randomUUID(),
  iat: sessionIat, exp: sessionIat + 604800, issued_at_us: sessionNowUs });

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name));
}

function installMock(resolvedPath, exportsValue) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: exportsValue,
  };
}

function clearRouteCache() {
  for (const key of Object.keys(require.cache)) {
    if (
      key.includes(`${path.sep}backend${path.sep}src${path.sep}routes${path.sep}estimateImport.js`)
      || key.includes(`${path.sep}backend${path.sep}src${path.sep}routes${path.sep}ros.js`)
      || key.includes(`${path.sep}backend${path.sep}src${path.sep}routes${path.sep}insuranceOcr.js`)
      || key.includes(`${path.sep}backend${path.sep}src${path.sep}middleware${path.sep}auth.js`)
    ) {
      delete require.cache[key];
    }
  }
}

function createDbMock() {
  const users = [{ id: 'user-1', role: 'technician', shop_id: 'shop-1', customer_id: null, cutoff_us: null, now_us: sessionNowUs }];
  const calls = [];
  let roId = null;
  let roNumber = null;
  let committed = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ source: 'client', sql: String(sql), params });
      if (sql === 'BEGIN') committed = false;
      if (sql === 'COMMIT') committed = true;
      if (sql === 'SELECT id::text AS id, is_internal_test_shop FROM shops WHERE id::text = $1') return { rows: params[0] === 'shop-1' ? [{ id: 'shop-1', is_internal_test_shop: false }] : [] };
      if (sql.startsWith('SELECT id::text AS id, shop_id::text AS shop_id FROM repair_orders')) return { rows: params[0] === roId && params[1] === 'shop-1' ? [{ id: roId, shop_id: 'shop-1' }] : [] };
      if (/INSERT INTO repair_orders/i.test(sql)) {
        roId = params[0];
        roNumber = params[2];
      }
      if (/SELECT \* FROM repair_orders WHERE id = \$1 AND shop_id = \$2/i.test(sql)) {
        return {
          rows: [{
            id: roId,
            shop_id: params[1],
            ro_number: roNumber,
            customer_id: params[2] || null,
            vehicle_id: null,
            deductible_waived: 0,
            referral_fee: 0,
            goodwill_repair_cost: 0,
          }],
        };
      }
      if (/SELECT id, deductible_waived, referral_fee, goodwill_repair_cost/i.test(sql)) {
        return {
          rows: [{
            id: params[0],
            deductible_waived: 0,
            referral_fee: 0,
            goodwill_repair_cost: 0,
          }],
        };
      }
      if (/COALESCE\(SUM\(total\)/i.test(sql)) {
        return {
          rows: [{
            subtotal: 892.95,
            labor_total: 276.7,
            parts_total: 435.25,
            sublet_total: 200,
            taxable_subtotal: 435.25,
            line_count: 5,
          }],
        };
      }
      if (/SELECT COALESCE\(tax_rate/i.test(sql)) {
        return { rows: [{ tax_rate: 0 }] };
      }
      return { rows: [] };
    },
    release() {
      calls.push({ source: 'client', sql: 'release', params: [] });
    },
  };

  const db = {
    calls,
    pool: {
      async connect() {
        calls.push({ source: 'pool', sql: 'connect', params: [] });
        return client;
      },
    },
    async dbGet(sql, params = []) {
      calls.push({ source: 'dbGet', sql: String(sql), params });
      if (/revoked_tokens/i.test(sql)) return null;
      if (/FROM users WHERE id = \$1/i.test(sql)) return users.find(user => user.id === params[0]) || null;
      if (/SELECT plan, trial_ends_at FROM shops/i.test(sql)) return { plan: 'paid', trial_ends_at: null };
      if (/SELECT id FROM shops WHERE id = \$1/i.test(sql)) return { id: params[0] };
      if (/MAX\(/i.test(sql) && /FROM repair_orders/i.test(sql)) return { n: 0 };
      if (/row_to_json\(v\)/i.test(sql)) {
        return {
          vehicle: { id: 'vehicle-1' },
          customer: { id: 'customer-1' },
          log: [],
          parts: [],
          assigned_tech: null,
          has_portal_access: false,
        };
      }
      return null;
    },
    async dbAll(sql, params = []) {
      calls.push({ source: 'dbAll', sql: String(sql), params });
      if (sql === 'SELECT id::text AS id, is_internal_test_shop FROM shops WHERE id::text = $1') return params[0] === 'shop-1' ? [{ id: 'shop-1', is_internal_test_shop: false }] : [];
      // A separate pool reader cannot see a newly inserted, uncommitted RO.
      if (sql.startsWith('SELECT id::text AS id, shop_id::text AS shop_id FROM repair_orders')) return committed && params[0] === roId && params[1] === 'shop-1' ? [{ id: roId, shop_id: 'shop-1' }] : [];
      return [];
    },
    async dbRun(sql, params = []) {
      calls.push({ source: 'dbRun', sql: String(sql), params });
      return { rowCount: 1 };
    },
  };
  return db;
}

function multipartBody(fieldName, filename, contentType, buffer) {
  const boundary = `----revv-test-${Date.now()}`;
  const head = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n`
    + `Content-Type: ${contentType}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, Buffer.from(buffer), tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function inject(app, { method, url, headers = {}, body = Buffer.alloc(0) }) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body.length ? [body] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      host: '127.0.0.1',
      'content-length': String(body.length),
      ...headers,
    };
    req.connection = { remoteAddress: '127.0.0.1' };
    req.socket = req.connection;

    const chunks = [];
    const res = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = (name, value) => {
      res.headers[String(name).toLowerCase()] = value;
    };
    res.getHeader = (name) => res.headers[String(name).toLowerCase()];
    res.removeHeader = (name) => {
      delete res.headers[String(name).toLowerCase()];
    };
    res.writeHead = (statusCode, headersToSet = {}) => {
      res.statusCode = statusCode;
      for (const [name, value] of Object.entries(headersToSet)) res.setHeader(name, value);
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      Writable.prototype.end.call(res);
    };
    res.on('finish', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        headers: res.headers,
        text,
        json: text ? JSON.parse(text) : null,
      });
    });
    res.on('error', reject);
    app.handle(req, res, reject);
  });
}

async function withTestApp(dbMock, fn) {
  clearRouteCache();
  installMock(require.resolve('../src/db'), dbMock);
  const forbiddenProvider = () => { throw Error('Unexpected provider effect in estimate import fixture'); };
  installMock(require.resolve('../src/services/mailer'), { sendMail: forbiddenProvider });
  installMock(require.resolve('../src/services/sms'), { sendSMS: forbiddenProvider, isConfiguredForShop: async () => false });
  installMock(require.resolve('../src/services/quickbooks'), { syncInvoiceForRo: forbiddenProvider });
  installMock(require.resolve('../src/services/openai'), { getOpenAI: forbiddenProvider });
  installMock(require.resolve('../src/services/notifyOps'), { notifyOps: forbiddenProvider });
  installMock(require.resolve('../src/utils/discord'), { sendDiscordEmbed: forbiddenProvider });
  installMock(require.resolve('../src/services/notifications'), {
    createNotification: async () => {},
  });
  installMock(require.resolve('../src/services/customerOptInConfirmation'), {
    sendCustomerOptInConfirmation: async () => {},
  });

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/estimate-import', require('../src/routes/estimateImport'));
  return fn(app);
}

function authHeader(role = 'technician') {
  const token = jwt.sign({ id: 'user-1', shop_id: 'shop-1', role, ...sessionClaims() }, process.env.JWT_SECRET, { algorithm: 'HS256' });
  return { authorization: `Bearer ${token}` };
}

test('parse-bms returns OCR-compatible parsed contract with BMS enrichment fields', async () => {
  const dbMock = createDbMock();
  await withTestApp(dbMock, async (app) => {
    const multipart = multipartBody('bms_file', 'cieca-sample.xml', 'application/xml', fixture('cieca-sample.xml'));
    const res = await inject(app, {
      method: 'POST',
      url: '/api/estimate-import/parse-bms',
      headers: { ...authHeader(), 'content-type': multipart.contentType },
      body: multipart.body,
    });
    const body = res.json;

    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.parsed.customer_name, 'Casey Rivera');
    assert.equal(body.parsed.vehicle_make, 'Toyota');
    assert.deepEqual(body.parsed.line_items[1], {
      description: 'REPL rear bumper cover',
      type: 'parts',
      quantity: 1,
      unit_price: 435.25,
      operation_code: 'REPL',
      labor_units: null,
      part_type: 'OEM',
      part_number: '52159-06999',
    });
  });
});

test('create reuses import-estimate path and writes shop-scoped RO, customer, vehicle, parts requests, and operations', async () => {
  const dbMock = createDbMock();
  await withTestApp(dbMock, async (app) => {
    const parsed = require('../src/lib/bmsParser').parseBms(fixture('cieca-sample.xml'));
    const bodyBuffer = Buffer.from(JSON.stringify({ parsed }));
    const res = await inject(app, {
      method: 'POST',
      url: '/api/estimate-import/create',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: bodyBuffer,
    });
    const body = res.json;

    assert.equal(res.status, 201);
    assert.equal(body.success, true);
    assert.equal(body.imported_line_count, 5);

    const inserts = dbMock.calls.filter((call) => /^INSERT INTO/i.test(call.sql.trim()));
    const customerInsert = inserts.find((call) => /INSERT INTO customers/i.test(call.sql));
    assert.equal(customerInsert.params[1], 'shop-1');
    assert.equal(customerInsert.params[4], false);
    assert.ok(inserts.some((call) => /INSERT INTO vehicles/i.test(call.sql) && call.params[1] === 'shop-1'));
    assert.ok(inserts.some((call) => /INSERT INTO repair_orders/i.test(call.sql) && call.params[1] === 'shop-1'));

    const partRequest = inserts.find((call) => /INSERT INTO parts_requests/i.test(call.sql));
    assert.ok(partRequest);
    assert.equal(partRequest.params[3], 'REPL rear bumper cover');
    assert.equal(partRequest.params[4], '52159-06999');
    assert.match(partRequest.params[6], /Part type: OEM/);
    assert.match(partRequest.params[6], /Operation: REPL/);

    const operations = inserts.filter((call) => /INSERT INTO ro_operations/i.test(call.sql));
    assert.equal(operations.length, 4);
    assert.ok(operations.some((call) => call.params[3] === 'RPR left quarter panel' && call.params[6] === 2.5 && call.params[7] === 65));
    assert.ok(operations.some((call) => call.params[3] === 'RNI tail lamp assembly for access' && call.params[6] === 0.3));
  });
});

test('import-estimate customer creation accepts only top-level staff attestation with a valid method', async () => {
  const dbMock = createDbMock();
  await withTestApp(dbMock, async app => {
    app.post('/consent-regression', (req, res) => {
      req.user = { id: 'user-1', shop_id: 'shop-1' };
      return require('../src/routes/ros').importEstimateHandler(req, res);
    });
    for (const nested of [false, true]) {
      for (const choice of [{}, ...[null, false, 'true', 'false', '1', 1, {}, [], true].map(sms_consent => ({ sms_consent })),
        ...['verbal', 'written', 'ocr', '', null].map(sms_consent_method => ({ sms_consent: true, sms_consent_method }))]) {
        dbMock.calls.length = 0;
        const body = {
          customer: { name: 'Synthetic Consent Customer', ...(nested ? choice : {}), sms_consent_at: '2000-01-01T00:00:00Z', sms_consent_by: 'spoofed-ocr' },
          sms_consent_at: '2000-01-01T00:00:00Z', sms_consent_by: 'spoofed-staff',
          vehicle: { make: 'Toyota', model: 'Camry' },
          ...(!nested ? choice : {}),
        };
        const started = Date.now();
        const res = await inject(app, {
          method: 'POST', url: '/consent-regression',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify(body)),
        });
        if (!nested && choice.sms_consent === true && !['verbal', 'written'].includes(choice.sms_consent_method)) {
          assert.equal(res.status, 400);
          assert.equal(dbMock.calls.some(call => /INSERT|UPDATE|DELETE/i.test(call.sql)), false);
          continue;
        }
        assert.equal(res.status, 201);
        const insert = dbMock.calls.find(call => /INSERT INTO customers/i.test(call.sql));
        assert.equal(insert.params[1], 'shop-1');
        const confirmed = !nested && choice.sms_consent === true;
        assert.equal(insert.params[4], confirmed);
        if (confirmed) {
          assert.equal(insert.params[10], choice.sms_consent_method);
          assert.equal(insert.params[11], 'user-1');
          assert.ok(new Date(insert.params[9]).getTime() >= started);
          assert.ok(new Date(insert.params[9]).getTime() <= Date.now());
        } else assert.deepEqual(insert.params.slice(9, 12), [null, null, null]);
      }
    }
  });
});

test('malformed or XXE upload is rejected safely and performs no DB writes', async () => {
  const dbMock = createDbMock();
  await withTestApp(dbMock, async (app) => {
    const xxe = Buffer.from(`<?xml version="1.0"?>
<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<Estimate><InsuranceCompanyName>&xxe;</InsuranceCompanyName></Estimate>`);
    const multipart = multipartBody('bms_file', 'attack.xml', 'application/xml', xxe);
    const res = await inject(app, {
      method: 'POST',
      url: '/api/estimate-import/parse-bms',
      headers: { ...authHeader(), 'content-type': multipart.contentType },
      body: multipart.body,
    });
    const body = res.json;

    assert.equal(res.status, 400);
    assert.equal(body.success, false);
    assert.match(body.error, /Invalid|Could not parse/);
    assert.equal(dbMock.calls.some((call) => /INSERT|UPDATE|DELETE|BEGIN|COMMIT/i.test(call.sql)), false);
  });
});
