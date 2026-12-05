const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

function installMock(resolvedPath, exportsValue) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: exportsValue,
  };
}

function clearJobCache() {
  for (const key of Object.keys(require.cache)) {
    if (
      key.includes(`${path.sep}backend${path.sep}src${path.sep}jobs${path.sep}feedbackDailyAudit.js`)
      || key.includes(`${path.sep}backend${path.sep}src${path.sep}db${path.sep}index.js`)
    ) {
      delete require.cache[key];
    }
  }
}

function fixture({ flag = false, missing = false, lockedFlag = flag } = {}) {
  clearJobCache();
  const calls = [], transactions = [], committed = [];
  let connections = 0, releases = 0;
  const readPolicy = async (sql, params, value) => {
    assert.match(sql, /SELECT id::text AS id, is_internal_test_shop FROM shops/);
    assert.deepEqual(params, ['ordinary-shop']);
    return missing ? [] : [{ id: 'ordinary-shop', is_internal_test_shop: value }];
  };
  installMock(require.resolve('../db'), {
    async dbAll(sql, params) {
      if (sql === 'SELECT id FROM shops WHERE is_internal_test_shop IS FALSE ORDER BY id') {
        return missing || flag ? [] : [{ id: 'ordinary-shop' }];
      }
      return readPolicy(sql, params, flag);
    },
    pool: { async connect() {
      connections++;
      let active = false, pending = [];
      return {
        async query(sql, params) {
          if (sql === 'BEGIN') { assert.equal(active, false); active = true; }
          else {
            assert.equal(active, true, 'Queries must use the active transaction');
            if (sql === 'COMMIT' || sql === 'ROLLBACK') {
              if (sql === 'COMMIT') committed.push(...pending);
              pending = []; active = false;
            } else if (sql.includes('is_internal_test_shop') && sql.startsWith('SELECT')) {
              return { rows: await readPolicy(sql, params, lockedFlag) };
            } else {
              assert.deepEqual(params, ['ordinary-shop']);
              if (sql.startsWith('UPDATE feedback')) {
                assert.match(sql, /WHERE shop_id::text = \$1/);
                assert.match(sql, /s.is_internal_test_shop IS FALSE/);
                calls.push(sql); pending.push(sql);
                return { rowCount: sql.includes("status = 'closed'") ? 6 : 4 };
              }
              assert.equal(sql, 'SELECT id FROM shops WHERE id::text = $1 FOR SHARE');
            }
          }
          transactions.push(sql);
          return { rows: [] };
        },
        release() { assert.equal(active, false); releases++; },
      };
    } },
  });
  return { calls, transactions, committed,
    counts: () => ({ connections, releases }),
    run: require('../jobs/feedbackDailyAudit').runFeedbackDailyAudit };
}

test('daily feedback audit closes success-notification noise then assigns remaining open rows', async () => {
  const f = fixture();
  const { calls } = f;
  const result = await f.run();

  assert.deepEqual(result, { closedNoise: 6, assigned: 4 });
  assert.match(calls[0], /items imported from insurance estimate/);
  assert.match(calls[0], /daily-feedback-audit/);
  assert.match(calls[1], /routed_to = CASE/);
  assert.match(calls[1], /LOWER\(TRIM\(COALESCE\(routed_to, ''\)\)\) IN \('codex', 'codex 5\.3', 'colonel zordon'\)/);
  assert.match(calls[1], /THEN 'Hermes'/);
  assert.match(calls[1], /ELSE 'Codex'/);
  assert.deepEqual(f.committed, calls);
  assert.deepEqual(f.counts(), { connections: 2, releases: 2 });
  assert.deepEqual(f.transactions, [
    'BEGIN', 'SELECT id FROM shops WHERE id::text = $1 FOR SHARE', 'COMMIT',
    'BEGIN', 'SELECT id FROM shops WHERE id::text = $1 FOR SHARE', 'COMMIT',
  ]);
});

test('feedback audit denies flagged or missing policy and rolls back a locked-policy change', async () => {
  for (const options of [{ flag: true }, { missing: true }, { lockedFlag: true }]) {
    const f = fixture(options);
    assert.deepEqual(await f.run('ordinary-shop'), { closedNoise: 0, assigned: 0 });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.committed, []);
    const count = options.lockedFlag ? 2 : 0;
    assert.deepEqual(f.counts(), { connections: count, releases: count });
    assert.equal(f.transactions.filter(sql => sql === 'ROLLBACK').length, count);
    assert.equal(f.transactions.includes('COMMIT'), false);
  }
});
