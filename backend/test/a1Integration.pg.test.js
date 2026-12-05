'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withIntegration, password, nextPassword, modes } = require('./a1Integration.fixture');

// Missing explicit DB authorization, dependencies, containment, or PG is a FAIL,
// never a silent skip. Source-only builder: Hermes owns ALL runtime execution.
// This suite certifies neither a production snapshot nor superadmin cross-shop
// authority. Startup/schema-absent transitions remain in internalTestShop.test.js.
for (const mode of modes) test(`A1 independent HTTP applications: ${mode.name}`, { timeout: 180000 }, async t => {
  await withIntegration(t, mode, async h => {
    const [left, right] = h.workers, [shop, otherShop] = h.shops;
    const put = (worker, token, target, body) => h.request(worker, 'PUT', `/api/users/${target.id}`, body, token);
    const identities = [];
    for (const tenant of h.shops) {
      const group = {};
      for (const role of ['owner', 'admin', 'employee', 'customer']) {
        const row = await h.user(role, tenant);
        row.token = role === 'customer'
          ? await left.command('issueLegacyCustomer', { userId: row.id }) : await h.login(left, row);
        group[role] = row;
      }
      identities.push(group);
    }
    const [a, b] = identities;
    async function denied(worker, actor, target, body, status = 403, method = 'PUT', suffix = '') {
      const before = await h.snapshot(target.id), count = await h.writes(target.id);
      const response = await h.request(worker, method, `/api/users/${target.id}${suffix}`, body, actor.token);
      assert.equal(response.status, status);
      assert.deepEqual(Object.keys(response.body), ['error']);
      await h.unchanged(target, before, count);
    }
    async function monotonic(id, floor = 0n) {
      const cutoff = await h.cutoff(id);
      assert.match(cutoff.text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      assert.ok(BigInt(cutoff.us) >= floor, 'Cutoff never lowers');
      assert.ok(BigInt(cutoff.us) <= BigInt(cutoff.now), 'No future marker');
      const { rows } = await h.pool.query(`SELECT before_us,after_us,observed_us FROM mutation_audit
        WHERE user_id=$1 AND after_us IS NOT NULL ORDER BY sequence`, [id]);
      for (const row of rows) {
        if (row.before_us !== null) assert.ok(BigInt(row.after_us) >= BigInt(row.before_us));
        assert.ok(BigInt(row.after_us) <= BigInt(row.observed_us), 'Each committed cutoff is at/before its real audit clock');
      }
      if (mode.cutoff === 'TEXT') {
        const stored = (await h.snapshot(id)).revoke_all_before;
        assert.equal(stored, cutoff.text, 'Exactly six persisted fractional digits, no Date truncation');
      }
      return BigInt(cutoff.us);
    }

    await t.test('synthetic schema pins production metadata, unique email and real FKs', async () => {
      const { rows } = await h.pool.query(`SELECT table_name,column_name,data_type FROM information_schema.columns
        WHERE table_schema=current_schema() AND table_name IN ('users','password_reset_tokens','revoked_tokens','shops')`);
      const types = Object.fromEntries(rows.map(row => [`${row.table_name}.${row.column_name}`, row.data_type]));
      assert.equal(types['users.id'], mode.id.toLowerCase());
      assert.equal(types['users.shop_id'], 'text');
      assert.equal(types['users.customer_id'], 'text');
      assert.equal(types['users.revoke_all_before'], mode.cutoff === 'TEXT' ? 'text' : 'timestamp with time zone');
      for (const key of ['password_reset_tokens.id', 'password_reset_tokens.token', 'password_reset_tokens.expires_at',
        'revoked_tokens.id', 'revoked_tokens.token_jti']) assert.equal(types[key], 'text');
      for (const key of ['password_reset_tokens.user_id', 'revoked_tokens.user_id']) assert.equal(types[key], mode.id.toLowerCase());
      assert.equal(types['password_reset_tokens.used'], 'smallint');
      assert.equal(types['revoked_tokens.revoked_at'], 'timestamp with time zone');
      assert.equal(types['shops.is_internal_test_shop'], 'boolean');
      const constraints = (await h.pool.query(`SELECT conrelid::regclass::text AS relation, contype,
        pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace=current_schema()::regnamespace`)).rows;
      assert.ok(constraints.some(row => row.relation === 'users' && row.contype === 'u' && row.definition === 'UNIQUE (email)'));
      for (const [relation, column, parent] of [['users', 'shop_id', 'shops'], ['users', 'customer_id', 'customers'],
        ['password_reset_tokens', 'user_id', 'users'], ['revoked_tokens', 'user_id', 'users']]) {
        assert.ok(constraints.some(row => row.relation === relation && row.contype === 'f'
          && row.definition === `FOREIGN KEY (${column}) REFERENCES ${parent}(id)`));
      }
    });

    await t.test('real login/auth/users/ROS routes scope positive reads across independent processes', async () => {
      for (const group of identities) {
        for (const worker of h.workers) {
          await h.sessions(worker, group.owner.token, 200, group.owner.shop_id);
          const response = await h.request(worker, 'GET', '/api/users', undefined, group.admin.token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.users.map(row => row.id).sort(), Object.values(group).map(row => row.id).sort());
        }
        assert.equal((await h.request(right, 'POST', '/api/auth/login', {
          email: group.customer.email, password,
        })).status, 403, 'Legacy customer login remains retired');
        assert.equal((await h.request(right, 'GET', '/api/ros', undefined, group.customer.token)).status, 403);
      }
      for (const token of [undefined, 'invalid.signature.token']) {
        assert.equal((await h.request(right, 'GET', '/api/users', undefined, token)).status, 401);
      }
    });

    await t.test('persisted legacy owner/admin case variants deny takeover/demotion with zero writes', async () => {
      // Synthetic variants are intentional regression inputs, not a claim that
      // the coordinator found any such records in a production snapshot.
      for (const ownerRole of ['owner', 'OWNER', 'OwNeR']) {
        const owner = await h.user(ownerRole); owner.token = await h.login(left, owner);
        for (const adminRole of ['admin', 'ADMIN', 'AdMiN']) {
          const admin = await h.user(adminRole); admin.token = await h.login(right, admin);
          assert.equal(h.claims(admin.token).role, 'admin');
          for (const body of [{ email: `${randomUUID()}@example.test`, password: nextPassword },
            { role: 'admin' }, { name: 'Denied owner edit' }]) await denied(right, admin, owner, body);
          await denied(right, admin, owner, undefined, 403, 'DELETE');
          await denied(right, admin, owner, { password: nextPassword }, 403, 'POST', '/reset-password');
        }
        assert.equal(h.claims(owner.token).role, 'owner');
        await denied(left, owner, owner, { role: 'admin' });
        const count = await h.writes(owner.id);
        assert.equal((await put(left, owner.token, owner, { name: 'Owner self edit', role: 'owner' })).status, 200);
        assert.equal(await h.writes(owner.id), count + 1);
        assert.equal((await h.snapshot(owner.id)).role, ownerRole, 'Persisted legacy spelling remains intact');
        await h.sessions(right, await h.login(left, owner), 200);
        assert.equal((await h.request(right, 'POST', '/api/auth/login', { email: owner.email, password: nextPassword })).status, 401);
      }
    });

    await t.test('authorized ordinary edits succeed; ordinary/customer and cross-tenant writes deny', async () => {
      for (const actor of [a.employee, a.customer]) await denied(left, actor, a.owner, { password: nextPassword });
      await denied(left, a.admin, b.owner, { password: nextPassword }, 404);
      await denied(right, b.admin, a.employee, { name: 'Wrong tenant' }, 404);
      const target = await h.user('employee'), token = await h.login(left, target);
      const count = await h.writes(target.id);
      assert.equal((await put(right, a.admin.token, target, { name: 'Managed ordinary', phone: '5550100010' })).status, 200);
      assert.equal(await h.writes(target.id), count + 1);
      assert.equal((await h.snapshot(target.id)).name, 'Managed ordinary');
      assert.equal((await h.cutoff(target.id)).us, null, 'Display-only edit does not revoke');
      await h.sessions(left, token, 200);
    });

    await t.test('role/email/password changes revoke old sessions across processes; precise fresh login works', async () => {
      for (const field of ['role', 'email', 'password']) {
        const target = await h.user('employee');
        // Known past microseconds test precision without a mocked clock or future marker.
        await h.pool.query(`UPDATE users SET revoke_all_before=to_char(
          date_trunc('second',clock_timestamp()-interval '10 seconds') + interval '0.123456 seconds',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')::${mode.cutoff} WHERE id=$1`, [target.id]);
        const initial = await h.cutoff(target.id);
        assert.match(initial.us, /123456$/);
        const old = await h.login(left, target);
        await h.sessions(right, old, 200);
        const update = field === 'role' ? { role: 'staff' }
          : field === 'email' ? { email: `${randomUUID()}@example.test` } : { password: nextPassword };
        const count = await h.writes(target.id);
        assert.equal((await put(right, a.admin.token, target, update)).status, 200);
        assert.equal(await h.writes(target.id), count + 1);
        const current = await monotonic(target.id, BigInt(initial.us));
        assert.ok(current >= BigInt(h.claims(old).issued_at_us));
        if (field === 'email') target.email = update.email;
        const fresh = await h.login(left, target, field === 'password' ? nextPassword : password);
        assert.ok(BigInt(h.claims(fresh).issued_at_us) > current, 'Real issuer samples after cutoff');
        for (const worker of h.workers) {
          await h.sessions(worker, old, 401);
          await h.sessions(worker, fresh, 200);
        }
      }
    });

    await t.test('actual issuer/store retain exact before/equal/after microsecond boundaries', async () => {
      const target = await h.user('employee'), token = await h.login(left, target);
      const issued = BigInt(h.claims(token).issued_at_us);
      for (const [offset, status] of [[-1n, 200], [0n, 401], [1n, 401]]) {
        const marker = issued + offset;
        await h.pool.query(`UPDATE users SET revoke_all_before=to_char(
          (to_timestamp(($2::bigint / 1000000)::double precision)
            + ($2::bigint % 1000000) * interval '1 microsecond') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')::${mode.cutoff} WHERE id=$1`, [target.id, String(marker)]);
        assert.equal(BigInt((await h.cutoff(target.id)).us), marker, 'No loss of a single microsecond');
        await monotonic(target.id, marker);
        for (const worker of h.workers) await h.sessions(worker, token, status);
        const fresh = await h.login(right, target);
        assert.ok(BigInt(h.claims(fresh).issued_at_us) > marker);
        await h.sessions(left, fresh, 200);
      }
    });

    await t.test('deferred commit failure and UNIQUE conflict roll back credentials/cutoff/audit atomically', async () => {
      const target = await h.user('employee'), token = await h.login(left, target);
      const before = await h.snapshot(target.id), count = await h.writes(target.id);
      assert.equal((await put(right, a.admin.token, target, { email: a.owner.email, password: nextPassword })).status, 409);
      await h.unchanged(target, before, count);
      await h.pool.query('INSERT INTO fail_mutation VALUES ($1)', [target.id]);
      try {
        const response = await put(right, a.admin.token, target, { email: `${randomUUID()}@example.test`, role: 'admin', password: nextPassword });
        assert.equal(response.status, 500);
        assert.deepEqual(response.body, { error: 'Account mutation failed' });
        await h.unchanged(target, before, count);
        await h.sessions(left, token, 200);
        await h.sessions(right, await h.login(left, target), 200);
      } finally { await h.pool.query('DELETE FROM fail_mutation WHERE user_id=$1', [target.id]); }
    });

    await t.test('logout-all preserves atomic rollback and exact cutoffs for shop and NULL-shop accounts', async () => {
      for (const membership of [shop, null]) {
        const target = await h.user('employee', membership), token = await h.login(left, target);
        const before = await h.snapshot(target.id), count = await h.writes(target.id);
        await h.pool.query('INSERT INTO fail_mutation VALUES ($1)', [target.id]);
        try {
          const response = await h.request(right, 'POST', '/api/auth/logout-all', {}, token);
          assert.equal(response.status, 500, 'Deferred commit failure cannot report logout success');
          assert.deepEqual(response.body, { error: 'Logout failed' });
          await h.unchanged(target, before, count);
          assert.equal((await h.request(left, 'GET', '/api/auth/me', undefined, token)).status, 200);
        } finally { await h.pool.query('DELETE FROM fail_mutation WHERE user_id=$1', [target.id]); }
        let currentToken = token, floor = 0n;
        for (let attempt = 1; attempt <= 2; attempt++) {
          assert.equal((await h.request(right, 'POST', '/api/auth/logout-all', {}, currentToken)).status, 200);
          assert.equal(await h.writes(target.id), count + attempt, 'One committed cutoff per logout');
          floor = await monotonic(target.id, floor);
          for (const worker of h.workers) {
            assert.equal((await h.request(worker, 'GET', '/api/auth/me', undefined, currentToken)).status, 401);
          }
          currentToken = await h.login(left, target);
          assert.ok(BigInt(h.claims(currentToken).issued_at_us) > floor);
          assert.equal((await h.request(right, 'GET', '/api/auth/me', undefined, currentToken)).status, 200);
        }
      }
    });

    await t.test('two-process ordered owner attack preserves last owner, original credentials and zero writes', async () => {
      // Shop B has exactly one owner; no extra legacy owners were seeded there.
      const owner = b.owner;
      await h.pool.query("UPDATE users SET role='OwNeR' WHERE id=$1", [owner.id]);
      const before = await h.snapshot(owner.id), count = await h.writes(owner.id);
      const ownerCount = async () => Number((await h.pool.query("SELECT count(*) AS n FROM users WHERE shop_id=$1 AND lower(role)='owner'", [otherShop])).rows[0].n);
      assert.equal(await ownerCount(), 1);
      await h.ordered(owner,
        () => put(left, b.admin.token, owner, { email: `${randomUUID()}@example.test`, password: nextPassword }),
        () => put(right, owner.token, owner, { role: 'admin' }),
        async responses => {
          assert.deepEqual(responses.map(r => r.status), [403, 403]);
          await h.unchanged(owner, before, count);
          assert.equal(await ownerCount(), 1);
        });
      await h.ordered(owner,
        () => h.request(left, 'DELETE', `/api/users/${owner.id}`, undefined, b.admin.token),
        () => h.request(right, 'DELETE', `/api/users/${owner.id}`, undefined, owner.token),
        async responses => {
          assert.deepEqual(responses.map(r => r.status), [403, 400]);
          await h.unchanged(owner, before, count);
          assert.equal(await ownerCount(), 1);
        });
      await h.sessions(right, await h.login(left, owner), 200, otherShop);
    });

    await t.test('two-process overlapping owner self credential edits commit exactly once', async () => {
      const owner = await h.user('owner'), token = await h.login(left, owner);
      const emails = [`${randomUUID()}@example.test`, `${randomUUID()}@example.test`];
      const count = await h.writes(owner.id);
      await h.ordered(owner,
        () => put(left, token, owner, { email: emails[0], role: 'owner' }),
        () => put(right, token, owner, { email: emails[1], role: 'OWNER' }),
        async (responses, releaseUs) => {
          assert.deepEqual(responses.map(r => r.status), [200, 401]);
          assert.equal(await h.writes(owner.id), count + 1, 'One committed update only');
          assert.equal((await h.snapshot(owner.id)).email, emails[0]);
          assert.equal((await h.snapshot(owner.id)).role, 'owner');
          await monotonic(owner.id, BigInt(releaseUs));
          await h.sessions(right, token, 401);
          await h.sessions(left, await h.login(right, { ...owner, email: emails[0] }), 200);
        });
    });

    for (const credentialFirst of [true, false]) await t.test(`credential change vs logout-all: ${credentialFirst ? 'credential' : 'logout'} lock first`, async () => {
      const target = await h.user('employee'), token = await h.login(left, target);
      const count = await h.writes(target.id);
      const change = worker => put(worker, a.admin.token, target, { password: nextPassword });
      const logout = worker => h.request(worker, 'POST', '/api/auth/logout-all', {}, token);
      await h.ordered(target,
        () => credentialFirst ? change(left) : logout(left),
        () => credentialFirst ? logout(right) : change(right),
        async (responses, releaseUs) => {
          assert.deepEqual(responses.map(r => r.status), [200, 200]);
          assert.equal(await h.writes(target.id), count + 2, 'Each ordered mutation commits exactly once');
          const cutoff = await monotonic(target.id, BigInt(releaseUs));
          const audit = (await h.pool.query(`SELECT before_us,after_us FROM mutation_audit
            WHERE user_id=$1 AND operation='UPDATE' ORDER BY sequence`, [target.id])).rows;
          assert.equal(audit.length, 2);
          assert.equal(audit[1].before_us, audit[0].after_us, 'Second writer sees first exact microsecond cutoff');
          assert.equal(BigInt(audit[1].after_us), cutoff);
          for (const worker of h.workers) await h.sessions(worker, token, 401);
          const fresh = await h.login(right, target, nextPassword);
          assert.ok(BigInt(h.claims(fresh).issued_at_us) > cutoff);
          await h.sessions(left, fresh, 200);
          assert.equal((await h.request(right, 'POST', '/api/auth/login', { email: target.email, password })).status, 401);
        });
    });

    await t.test('A2 LIMITATION: reset routes change password but do not revoke existing sessions', async () => {
      // Explicitly document current behavior, never present A1 as reset lifecycle certification.
      for (const route of ['managed', 'public']) {
        const target = await h.user('employee'), old = await h.login(left, target);
        let response;
        if (route === 'managed') response = await h.request(right, 'POST', `/api/users/${target.id}/reset-password`, { password: nextPassword }, a.admin.token);
        else {
          const resetToken = randomUUID();
          await h.pool.query(`INSERT INTO password_reset_tokens(id,user_id,token,expires_at)
            VALUES ($1,$2,$3,to_char(clock_timestamp()+interval '1 hour','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`,
          [randomUUID(), target.id, resetToken]);
          response = await h.request(right, 'POST', '/api/auth/reset-password', { token: resetToken, password: nextPassword });
          assert.equal((await h.pool.query('SELECT used FROM password_reset_tokens WHERE token=$1', [resetToken])).rows[0].used, 1);
        }
        assert.equal(response.status, 200);
        assert.equal((await h.cutoff(target.id)).us, null, 'A2 reset-wide session limitation remains');
        await h.sessions(left, old, 200);
        await h.sessions(right, await h.login(left, target, nextPassword), 200);
      }
    });

    await t.test('real token revocation store denies the session on the other process', async () => {
      const row = await h.user('employee'), token = await h.login(left, row);
      assert.equal((await h.request(left, 'POST', '/api/auth/logout', {}, token)).status, 200);
      const result = await h.pool.query('SELECT user_id,revoked_at FROM revoked_tokens WHERE token_jti=$1', [h.claims(token).jti]);
      assert.equal(result.rowCount, 1);
      assert.equal(result.rows[0].user_id, row.id);
      assert.ok(result.rows[0].revoked_at);
      await h.sessions(right, token, 401);
      await h.sessions(right, await h.login(left, row), 200);
    });

    await t.test('mounted optional-public callers preserve persisted identity and close notifications on store failure', async () => {
      const ordinary = await h.user('staff'), internal = await h.user('staff', otherShop);
      const customer = b.customer, nullable = await h.user('staff', null);
      ordinary.token = await h.login(left, ordinary);
      internal.token = await h.login(right, internal);
      nullable.token = await h.login(left, nullable);
      // Policy changes AFTER issuance must be read at notification time.
      await h.pool.query('UPDATE shops SET is_internal_test_shop=TRUE WHERE id=$1', [otherShop]);
      async function prospect(worker, route, token, expected) {
        const requestId = randomUUID();
        const response = await h.request(worker, 'POST', route, {
          name: 'Synthetic prospect', email: `${randomUUID()}@example.test`,
          shop_id: shop, user_id: ordinary.id, is_internal_test_shop: true, is_test: true,
        }, token, requestId);
        assert.equal(response.status, 200);
        const observation = await worker.command('observation', { requestId });
        assert.equal(observation.notificationStarted, true, 'Actual caller invokes real notification helper');
        for (const [key, value] of Object.entries(expected)) assert.equal(observation[key], value, `Observed ${key}`);
      }
      // Each real limiter sees exactly five requests per process/route; no bypass.
      for (const route of ['/api/leads', '/api/waitlist']) {
        await prospect(left, route, undefined, { identity: 'anonymous', unavailable: false, attempts: 1, suppressed: false });
        await prospect(left, route, 'invalid.signature.token', { identity: 'anonymous', unavailable: false, attempts: 1 });
        await prospect(left, route, ordinary.token, { identity: ordinary.id, role: 'staff', shop, unavailable: false, attempts: 1 });
        await prospect(right, route, internal.token, { identity: internal.id, role: 'staff', shop: otherShop,
          unavailable: false, attempts: 0, suppressed: true, reason: 'INTERNAL_TEST_SHOP' });
        await prospect(right, route, customer.token, { identity: customer.id, role: 'customer', shop: otherShop,
          unavailable: false, attempts: 0, suppressed: true, reason: 'INTERNAL_TEST_SHOP' });
        await prospect(right, route, nullable.token, { identity: nullable.id, role: 'staff', shop: null,
          unavailable: false, attempts: 0, suppressed: true, reason: 'SHOP_POLICY_UNAVAILABLE' });
      }
      assert.equal((await h.request(right, 'GET', '/api/ros', undefined, nullable.token)).status, 403);
      assert.equal((await h.request(right, 'GET', '/api/users', undefined, customer.token)).status, 403);
      // Real PostgreSQL errors after valid signatures, NOT a fake dbGet exception.
      // Both user-clock and revoked-token store failures are exercised separately.
      for (const table of ['users', 'revoked_tokens']) {
        await h.pool.query(`ALTER TABLE ${table} RENAME TO ${table}_unavailable`);
        try {
          for (const route of ['/api/leads', '/api/waitlist']) {
            await prospect(left, route, ordinary.token, { identity: null, unavailable: true,
              attempts: 0, suppressed: true, reason: 'SHOP_POLICY_UNAVAILABLE' });
          }
          assert.equal((await h.request(right, 'GET', '/api/users', undefined, ordinary.token)).status, 503,
            'Required auth fails closed on the same store failure');
        } finally { await h.pool.query(`ALTER TABLE ${table}_unavailable RENAME TO ${table}`); }
      }
      assert.equal(Number((await h.pool.query('SELECT count(*) AS n FROM waitlist')).rows[0].n), 8,
        'All accepted waitlist requests persisted even when optional identity is unavailable');
      await h.pool.query('UPDATE shops SET is_internal_test_shop=FALSE WHERE id=$1', [otherShop]);
      await h.sessions(right, ordinary.token, 200);
    });
  });
});
