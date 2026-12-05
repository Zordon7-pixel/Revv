'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { withFixture, password, nextPassword, deferred, bounded } = require('./a1AccountMutation.fixture');

// SOURCE-ONLY delivery: run only after Hermes provisions owned local PG and
// qa-containment.cjs. Absence/denial of that setup is a failure, never a skip.
test('A1 real loopback HTTP and owned PostgreSQL account mutations', { timeout: 180000 }, async t => {
  await withFixture(t, async h => {
    const roles = ['owner', 'admin', 'assistant', 'employee', 'customer', 'superadmin'];
    const shops = [];
    for (const shop of [h.shop, h.otherShop]) {
      const identities = {};
      for (const role of roles) {
        const row = await h.user(role, shop);
        identities[role] = { ...row, token: role === 'customer' ? await h.customerToken(row) : await h.login(row) };
      }
      shops.push(identities);
    }
    const [a, b] = shops;
    await t.test('fresh authorized sessions in both shops return only their own seeded RO', async () => {
      for (const identities of [a, b]) {
        const token = await h.login(identities.owner);
        await h.sessions(token, 200);
        const response = await h.request('GET', '/api/ros', undefined, token);
        assert.equal(response.status, 200);
        assert.equal(response.body.ros.length, 1);
        const [ro] = response.body.ros;
        assert.equal(ro.shop_id, identities.owner.shop_id);
        assert.equal(ro.ro_number, `A1-${ro.id}`);
        assert.equal(ro.status, 'intake');
        assert.equal(ro.customer_name, 'Synthetic A1 customer');
        assert.equal(ro.customer_phone, '5550100003');
        assert.equal(ro.year, 2020);
        assert.equal(ro.make, 'Synthetic');
        assert.equal(ro.model, 'A1 fixture vehicle');
        assert.equal(ro.color, 'Blue');
      }
    });
    const put = (actor, target, body) => h.request('PUT', `/api/users/${target.id}`, body, actor.token);
    async function denied(actor, target, method, body, status = 403, suffix = '') {
      const before = await h.snapshot(target.id), count = await h.writes(target.id);
      const response = await h.request(method, `/api/users/${target.id}${suffix}`, body, actor.token);
      assert.equal(response.status, status);
      assert.deepEqual(Object.keys(response.body), ['error']);
      assert.ok(response.body.error.length < 150, 'Bounded safe error');
      await h.unchanged(target, before, count);
    }

    await t.test('reported admin owner takeover and demotion: zero writes, old credentials intact', async () => {
      for (const body of [{ email: 'takeover@example.test', password: nextPassword },
        { role: 'admin' }, { name: 'Unauthorized change' }, { phone: '5550100001' }, { role: 'owner' }]) {
        await denied(a.admin, a.owner, 'PUT', body);
      }
      await h.sessions(await h.login(a.owner), 200);
      assert.equal((await h.request('POST', '/api/auth/login', {
        email: a.owner.email, password: nextPassword,
      })).status, 401, 'Attempted takeover password must not work');
      assert.equal((await h.request('POST', '/api/auth/login', {
        email: 'takeover@example.test', password: nextPassword,
      })).status, 401, 'Attempted takeover email must not exist');
    });

    await t.test('last owner cannot demote/delete itself; second owner cannot mutate first owner', async () => {
      for (const role of ['admin', 'employee', 'staff', 'assistant', 'superadmin']) {
        await denied(b.owner, b.owner, 'PUT', { role });
      }
      await denied(b.owner, b.owner, 'DELETE', undefined, 400);
      assert.equal(Number((await h.pool.query("SELECT count(*) AS n FROM users WHERE shop_id = $1 AND lower(role) = 'owner'", [h.otherShop])).rows[0].n), 1);
      const second = await h.user('OwNeR'); second.token = await h.login(second);
      await denied(second, a.owner, 'PUT', { email: 'second-owner@example.test', password: nextPassword });
      await denied(second, a.owner, 'PUT', { role: 'employee' });
      await denied(second, a.owner, 'DELETE');
      await denied(second, a.owner, 'POST', { password: nextPassword }, 403, '/reset-password');
      await denied(second, second, 'PUT', { role: 'admin' });
    });

    await t.test('owner self fields and unchanged frontend owner role; no-op/name/phone do not revoke', async () => {
      const owner = await h.user('OWNER'); owner.token = await h.login(owner);
      const before = await h.cutoff(owner.id);
      let response = await put(owner, owner, { name: 'Updated owner', phone: '5550100002', role: 'owner' });
      assert.equal(response.status, 200);
      assert.equal(response.body.name, 'Updated owner');
      assert.equal(response.body.role, 'OWNER', 'Unchanged normalized role is not rewritten');
      assert.equal((await h.cutoff(owner.id)).text, before.text);
      assert.equal((await h.request('PUT', `/api/users/${owner.id.toUpperCase()}`,
        { role: 'owner' }, owner.token)).status, 200, 'Canonical UUID case does not change self identity');
      const writes = await h.writes(owner.id);
      response = await put(owner, owner, { role: 'OwNeR', email: owner.email, password });
      assert.equal(response.status, 200);
      assert.equal(await h.writes(owner.id), writes, 'Unchanged values cause no SQL update');
      await h.sessions(owner.token, 200);
      const email = `${randomUUID()}@example.test`;
      response = await put(owner, owner, { email: email.toUpperCase(), password: nextPassword, role: 'owner' });
      assert.equal(response.status, 200);
      assert.equal(response.body.email, email);
      assert.equal(Object.hasOwn(response.body, 'password_hash'), false);
      assert.equal(Object.hasOwn(response.body, 'revoke_all_before'), false);
      await h.sessions(owner.token, 401);
      assert.equal((await h.request('POST', '/api/auth/login', { email: owner.email, password })).status, 401);
      await h.sessions(await h.login({ ...owner, email }, nextPassword), 200);
    });

    await t.test('ordinary same-shop management, normalized actors/targets, and no promotion/self-grant', async () => {
      for (const actorRole of ['AdMiN', 'OWNER']) {
        const actor = await h.user(actorRole); actor.token = await h.login(actor);
        const target = await h.user('EmPlOyEe');
        assert.equal((await put(actor, target, { name: 'Managed account', phone: null, role: 'STAFF' })).status, 200);
        assert.equal((await h.snapshot(target.id)).role, 'staff');
        for (const role of ['owner', 'OWNER', 'superadmin', 'SuPeRaDmIn']) {
          await denied(actor, target, 'PUT', { role });
        }
        await denied(actor, actor, 'PUT', { role: 'superadmin' });
        if (actorRole === 'AdMiN') await denied(actor, actor, 'PUT', { role: 'owner' });
        assert.equal((await put(actor, target, { role: 'admin' })).status, 200);
        assert.equal((await h.snapshot(target.id)).role, 'admin');
      }
      for (const role of ['OwNeR', 'SUPERADMIN']) {
        const target = await h.user(role);
        for (const actor of [a.admin, a.owner]) {
          await denied(actor, target, 'PUT', { password: nextPassword });
          await denied(actor, target, 'DELETE');
          await denied(actor, target, 'POST', { password: nextPassword }, 403, '/reset-password');
        }
      }
      const customer = await h.user('customer');
      assert.equal((await put(a.admin, customer, { name: 'Managed legacy customer' })).status, 200);
    });

    await t.test('lower authority and cross-tenant requests never mutate accounts', async () => {
      const target = await h.user('employee');
      for (const role of ['assistant', 'employee', 'customer']) {
        await denied(a[role], target, 'PUT', { role: 'admin', email: 'forbidden@example.test', password: nextPassword });
        await denied(a[role], target, 'DELETE');
        await denied(a[role], target, 'POST', { password: nextPassword }, 403, '/reset-password');
      }
      for (const role of ['ASSISTANT', 'EmPlOyEe']) {
        const actor = await h.user(role); actor.token = await h.login(actor);
        await denied(actor, target, 'PUT', { name: 'Forbidden' });
      }
      for (const actor of [b.admin, b.owner]) {
        await denied(actor, target, 'PUT', { email: 'cross-tenant@example.test' }, 404);
        await denied(actor, target, 'DELETE', undefined, 404);
        await denied(actor, target, 'POST', { password: nextPassword }, 404, '/reset-password');
      }
    });

    await t.test('creation retains its four-role allowlist and denies lower actors', async () => {
      const body = role => ({ name: 'Synthetic created user', email: `${randomUUID()}@example.test`, password, role });
      for (const role of ['owner', 'superadmin', 'customer', 'technician', 'OWNER', 'SUPERADMIN']) {
        const before = Number((await h.pool.query('SELECT count(*) AS n FROM users')).rows[0].n);
        assert.equal((await h.request('POST', '/api/users', body(role), a.admin.token)).status, 400);
        assert.equal(Number((await h.pool.query('SELECT count(*) AS n FROM users')).rows[0].n), before);
      }
      for (const role of ['admin', 'employee', 'staff', 'assistant']) {
        assert.equal((await h.request('POST', '/api/users', body(role), a.admin.token)).status, 201);
      }
      for (const role of ['assistant', 'employee', 'customer']) {
        assert.equal((await h.request('POST', '/api/users', body('admin'), a[role].token)).status, 403);
        assert.equal((await h.request('POST', '/api/users/assistant', body('assistant'), a[role].token)).status, 403);
      }
    });

    await t.test('safe validation and unique-email SQL errors leave all fields and cutoff intact', async () => {
      const target = await h.user('employee');
      for (const body of [null, [], {}, { name: {} }, { name: ' ' }, { email: [] }, { email: 'invalid' },
        { phone: {} }, { phone: '1'.repeat(33) }, { name: 'n'.repeat(161) },
        { password: 123 }, { password: 'short' }, { password: 'a'.repeat(73) },
        { password: '😀'.repeat(20) }, { role: {} }, { role: ' owner ' }, { role: 'unknown' }]) {
        await denied(a.admin, target, 'PUT', body, 400);
      }
      await denied(a.admin, target, 'PUT', { email: a.owner.email, password: nextPassword, role: 'admin' }, 409);
    });

    await t.test('each actual role/email/password update revokes old real sessions; same-second real login succeeds', async () => {
      const unrelatedBefore = await h.snapshot(b.employee.id);
      for (const field of ['role', 'email', 'password']) {
        let sameSecond = false;
        const target = await h.user('employee');
        let credential = password, previousCutoff = 0n;
        for (let attempt = 0; attempt < 8; attempt++) {
          const old = await h.login(target, credential);
          await h.sessions(old, 200);
          const update = field === 'role' ? { role: attempt % 2 ? 'employee' : 'staff' }
            : field === 'email' ? { email: `${randomUUID()}@example.test` }
              : { password: attempt % 2 ? password : nextPassword };
          assert.equal((await put(a.admin, target, update)).status, 200);
          const cutoff = await h.cutoff(target.id);
          assert.match(cutoff.text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
          assert.ok(BigInt(cutoff.us) >= previousCutoff, 'Monotonic cutoff');
          assert.ok(BigInt(cutoff.us) <= BigInt(cutoff.now), 'No future cutoff');
          assert.ok(BigInt(cutoff.us) >= BigInt(h.claims(old).issued_at_us));
          previousCutoff = BigInt(cutoff.us);
          if (field === 'email') target.email = update.email;
          if (field === 'password') credential = update.password;
          const fresh = await h.login(target, credential);
          assert.ok(BigInt(h.claims(fresh).issued_at_us) > BigInt(cutoff.us));
          await h.sessions(old, 401);
          await h.sessions(fresh, 200);
          sameSecond = h.claims(old).iat === h.claims(fresh).iat
            && h.claims(fresh).iat === Number(BigInt(cutoff.us) / 1000000n);
          if (sameSecond) break;
        }
        assert.equal(sameSecond, true, `Must observe real same-second login after ${field} change`);
      }
      assert.equal(JSON.stringify(await h.snapshot(b.employee.id)) === JSON.stringify(unrelatedBefore), true);
      await h.sessions(b.employee.token, 200);
      await h.sessions(a.admin.token, 200);
    });

    await t.test('deferred SQL failure rolls back credentials, role, cutoff and audit together', async () => {
      const target = await h.user('employee'), old = await h.login(target);
      const before = await h.snapshot(target.id), count = await h.writes(target.id);
      await h.pool.query('INSERT INTO fail_mutation VALUES ($1)', [target.id]);
      try {
        const response = await put(a.admin, target, { email: `${randomUUID()}@example.test`, password: nextPassword, role: 'admin' });
        assert.equal(response.status, 500);
        assert.deepEqual(response.body, { error: 'Account mutation failed' });
        await h.unchanged(target, before, count);
        await h.sessions(old, 200);
        await h.sessions(await h.login(target), 200);
      } finally { await h.pool.query('DELETE FROM fail_mutation WHERE user_id = $1', [target.id]); }
    });

    // Observe actual PG lock waits; query submission alone is not proof of waiting.
    async function waitForLock(pid) {
      const deadline = process.hrtime.bigint() + 7000000000n;
      while (process.hrtime.bigint() < deadline) {
        const { rows: [state] } = await h.pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid]);
        if (state?.wait_event_type === 'Lock') return;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.fail('A1 database row lock wait was not observed');
    }
    async function lockRace({ method, actorChange, targetChange, expected }) {
      const actor = await h.user('AdMiN', h.shop, `10000000-0000-4000-8000-${randomUUID().slice(-12)}`);
      actor.token = await h.login(actor);
      const target = await h.user('employee', h.shop, `f0000000-0000-4000-8000-${randomUUID().slice(-12)}`);
      const locked = actorChange ? actor : target;
      const client = await h.pool.connect();
      const reached = deferred();
      let pending;
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [locked.id]);
        h.controls.observe = (sql, params, pid) => {
          if (sql.includes('FOR UPDATE') && sql.includes('FROM users') && params?.[0] === locked.id) reached.resolve(pid);
        };
        pending = h.request(method, `/api/users/${target.id}${method === 'POST' ? '/reset-password' : ''}`,
          method === 'DELETE' ? undefined : { password: nextPassword }, actor.token);
        await waitForLock(await bounded(reached.promise, 'mutation reaches held account'));
        h.controls.observe = null;
        const change = actorChange || targetChange;
        await client.query(`UPDATE users SET ${change.field} = $1 WHERE id = $2 AND shop_id = $3`,
          [change.value, locked.id, h.shop]);
        await client.query('COMMIT');
        const response = await pending;
        assert.equal(response.status, expected);
        const after = await h.snapshot(target.id);
        assert.ok(after, 'Concurrent mutation must not delete protected/moved target');
        assert.equal(after.email, target.email);
        assert.equal(after.revoke_all_before, null);
        assert.equal(await require('bcryptjs').compare(password, after.password_hash), true);
        assert.equal(await h.writes(target.id), targetChange ? 2 : 1, 'Only fixture authority change may write');
      } finally {
        h.controls.observe = null;
        await client.query('ROLLBACK'); client.release();
        if (pending) await Promise.allSettled([pending]);
      }
    }
    await t.test('PUT/DELETE/reset recheck actor and target roles/tenants after actual lock waits', async () => {
      for (const method of ['PUT', 'DELETE', 'POST']) {
        for (const role of ['assistant', 'EmPlOyEe', 'customer', 'OwNeR', 'superadmin']) {
          await lockRace({ method, actorChange: { field: 'role', value: role }, expected: 403 });
        }
        await lockRace({ method, actorChange: { field: 'shop_id', value: h.otherShop }, expected: 403 });
        for (const role of ['OwNeR', 'SUPERADMIN']) {
          await lockRace({ method, targetChange: { field: 'role', value: role }, expected: 403 });
        }
        await lockRace({ method, targetChange: { field: 'shop_id', value: h.otherShop }, expected: 404 });
      }
    });

    await t.test('concurrent owner attempts preserve normalized last owner with zero writes', async () => {
      // Shop B still has exactly its original owner; case normalization is real DB state.
      await h.pool.query("UPDATE users SET role = 'OWNER' WHERE id = $1", [b.owner.id]);
      const anotherAdmin = await h.user('admin', h.otherShop);
      anotherAdmin.token = await h.login(anotherAdmin);
      const before = await h.snapshot(b.owner.id), count = await h.writes(b.owner.id);
      const blocker = await h.pool.connect();
      const reached = deferred(); let waiting = 0, pending = [];
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [b.owner.id]);
        h.controls.observe = (sql, params) => {
          if (sql.includes('FOR UPDATE') && params?.[0] === b.owner.id && ++waiting === 4) reached.resolve();
        };
        pending = [put(b.admin, b.owner, { email: 'race@example.test', password: nextPassword }),
          put(b.owner, b.owner, { role: 'admin' }),
          h.request('DELETE', `/api/users/${b.owner.id}`, undefined, anotherAdmin.token),
          h.request('DELETE', `/api/users/${b.owner.id}`, undefined, b.owner.token)];
        await bounded(reached.promise, 'concurrent owner requests');
        await blocker.query('COMMIT');
        assert.deepEqual((await Promise.all(pending)).map(r => r.status), [403, 403, 403, 400]);
        await h.unchanged(b.owner, before, count);
        assert.equal(Number((await h.pool.query("SELECT count(*) AS n FROM users WHERE shop_id = $1 AND lower(role) = 'owner'", [h.otherShop])).rows[0].n), 1);
      } finally {
        h.controls.observe = null;
        await blocker.query('ROLLBACK'); blocker.release();
        await Promise.allSettled(pending);
      }
    });

    await t.test('successful concurrent writes sample after lock and never lower logout-all cutoff', async () => {
      const target = await h.user('employee'), old = await h.login(target);
      const blocker = await h.pool.connect(), reached = deferred();
      let pending;
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target.id]);
        h.controls.observe = (sql, params, pid) => {
          if (sql.includes('FOR UPDATE') && params?.[0] === target.id) reached.resolve(pid);
        };
        pending = put(a.admin, target, { email: `${randomUUID()}@example.test` });
        await waitForLock(await bounded(reached.promise, 'successful mutation lock'));
        h.controls.observe = null;
        const during = await h.login(target);
        const releaseTime = (await h.pool.query('SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint::text AS us')).rows[0].us;
        await blocker.query('COMMIT');
        const response = await pending;
        assert.equal(response.status, 200);
        const first = await h.cutoff(target.id);
        assert.ok(BigInt(first.us) >= BigInt(releaseTime));
        await h.sessions(old, 401); await h.sessions(during, 401);
        target.email = response.body.email;
        const fresh = await h.login(target);
        await h.sessions(fresh, 200);
        assert.equal((await h.request('POST', '/api/auth/logout-all', {}, fresh)).status, 200);
        const loggedOut = await h.cutoff(target.id);
        assert.ok(BigInt(loggedOut.us) >= BigInt(first.us));
        assert.equal((await put(a.admin, target, { role: 'staff' })).status, 200);
        assert.ok(BigInt((await h.cutoff(target.id)).us) >= BigInt(loggedOut.us));
      } finally {
        h.controls.observe = null;
        await blocker.query('ROLLBACK'); blocker.release();
        if (pending) await Promise.allSettled([pending]);
      }
    });

    await t.test('reciprocal admin mutations use the same lock order and both complete', async () => {
      const left = await h.user('admin', h.shop, `20000000-0000-4000-8000-${randomUUID().slice(-12)}`);
      const right = await h.user('ADMIN', h.shop, `e0000000-0000-4000-8000-${randomUUID().slice(-12)}`);
      left.token = await h.login(left); right.token = await h.login(right);
      const blocker = await h.pool.connect(), reached = deferred();
      let waiting = 0, pending = [];
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [left.id]);
        h.controls.observe = (sql, params) => {
          if (sql.includes('FOR UPDATE') && params?.[0] === left.id && ++waiting === 2) reached.resolve();
        };
        pending = [put(left, right, { name: 'Right managed' }), put(right, left, { name: 'Left managed' })];
        await bounded(reached.promise, 'both reciprocal requests reach first ordered lock');
        await blocker.query('COMMIT');
        assert.deepEqual((await Promise.all(pending)).map(r => r.status), [200, 200]);
        assert.equal((await h.snapshot(left.id)).name, 'Left managed');
        assert.equal((await h.snapshot(right.id)).name, 'Right managed');
        assert.equal((await h.cutoff(left.id)).text, null);
        assert.equal((await h.cutoff(right.id)).text, null);
        await h.sessions(left.token, 200); await h.sessions(right.token, 200);
      } finally {
        h.controls.observe = null;
        await blocker.query('ROLLBACK'); blocker.release();
        await Promise.allSettled(pending);
      }
    });

    await t.test('overlapping owner self edits recheck the locked session cutoff', async () => {
      const owner = await h.user('owner'); owner.token = await h.login(owner);
      const blocker = await h.pool.connect(), reached = deferred();
      let waiting = 0, pending = [];
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner.id]);
        h.controls.observe = (sql, params) => {
          if (sql.includes('FOR UPDATE') && params?.[0] === owner.id && ++waiting === 2) reached.resolve();
        };
        pending = [put(owner, owner, { email: `${randomUUID()}@example.test`, role: 'owner' }),
          put(owner, owner, { email: `${randomUUID()}@example.test`, role: 'OWNER' })];
        await bounded(reached.promise, 'both owner self edits reach held row');
        await blocker.query('COMMIT');
        const responses = await Promise.all(pending);
        assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
        assert.equal(await h.writes(owner.id), 2, 'Only one update after original fixture INSERT');
        assert.equal((await h.snapshot(owner.id)).role, 'owner');
        await h.sessions(owner.token, 401);
        await h.sessions(await h.login({ ...owner, email: responses.find(r => r.status === 200).body.email }), 200);
      } finally {
        h.controls.observe = null;
        await blocker.query('ROLLBACK'); blocker.release();
        await Promise.allSettled(pending);
      }
    });

    await t.test('ordinary reset/delete still work; reset-wide session revocation is explicitly A2', async () => {
      const target = await h.user('employee');
      const response = await h.request('POST', `/api/users/${target.id}/reset-password`, { password: nextPassword }, a.admin.token);
      assert.equal(response.status, 200);
      await h.sessions(await h.login(target, nextPassword), 200);
      const old = await h.login(target, nextPassword);
      assert.equal((await h.request('DELETE', `/api/users/${target.id}`, undefined, a.admin.token)).status, 200);
      assert.equal(await h.snapshot(target.id), undefined);
      await h.sessions(old, 401);
    });
  });
});
