const router  = require('express').Router();
const bcrypt  = require('bcryptjs');
const { pool, dbGet, dbAll, dbRun } = require('../db');
const auth    = require('../middleware/auth');
const { requireAdmin } = require('../middleware/roles');
const { v4: uuidv4 }   = require('uuid');

const managedRoles = ['admin', 'employee', 'staff', 'assistant'];
const publicUserColumns = 'id, name, email, phone, role, customer_id, created_at';
class AccountError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function accountError(res, error) {
  if (error instanceof AccountError) return res.status(error.status).json({ error: error.message });
  if (error.code === '23505') return res.status(409).json({ error: 'Email already in use' });
  if (error.code === '22P02') return res.status(400).json({ error: 'Invalid account input' });
  return res.status(500).json({ error: 'Account mutation failed' });
}
function accountInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AccountError(400, 'Invalid account input');
  const input = {};
  for (const field of ['name', 'email', 'phone', 'password', 'role']) {
    if (!Object.hasOwn(body, field)) continue;
    const value = body[field];
    if (field === 'phone' && value === null) { input.phone = null; continue; }
    if (typeof value !== 'string') throw new AccountError(400, 'Invalid account input');
    if (field === 'password') {
      if (value.length < 8 || Buffer.byteLength(value, 'utf8') > 72) {
        throw new AccountError(400, 'Password must be at least 8 characters and at most 72 bytes');
      }
      input.password = value;
    } else if (field === 'role') {
      input.role = auth.normalizeRole(value);
      if (!input.role) throw new AccountError(400, 'Invalid role');
    } else {
      const limit = { name: 160, email: 254, phone: 32 }[field];
      if (value.length > limit || /[\x00-\x1f\x7f]/.test(value)) throw new AccountError(400, 'Invalid account input');
      input[field] = value.trim();
      if (field !== 'phone' && !input[field]) throw new AccountError(400, 'Invalid account input');
      if (field === 'email') {
        input.email = input.email.toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) throw new AccountError(400, 'Invalid email');
      }
      if (field === 'phone') input.phone ||= null;
    }
  }
  if (!Object.keys(input).length) throw new AccountError(400, 'No valid fields to update');
  return input;
}

// Lock BOTH persisted accounts before authorizing. A stable order also handles
// reciprocal admin requests. READ COMMITTED locking reads see changes committed
// while waiting; every subsequent write retains the authenticated tenant predicate.
async function withAccounts(req, targetId, mutate) {
  // users.id is UUID in both supported shop-ID schemas. Reject alternate UUID
  // spellings so two requests cannot choose conflicting lock orders for aliases.
  if (typeof targetId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(targetId)) {
    throw new AccountError(400, 'Invalid account');
  }
  targetId = targetId.toLowerCase();
  const actorId = req.user.id;
  const client = await pool.connect();
  let discard;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const accounts = new Map();
    for (const id of [...new Set([actorId, targetId])].sort()) {
      const { rows: [row] } = await client.query(`SELECT *,
        (EXTRACT(EPOCH FROM revoke_all_before::timestamptz) * 1000000)::bigint::text AS cutoff_us
        FROM users WHERE id = $1 AND shop_id = $2 FOR UPDATE`, [id, req.user.shop_id]);
      accounts.set(id, row);
    }
    const actor = accounts.get(actorId), target = accounts.get(targetId);
    const actorRole = auth.normalizeRole(actor?.role);
    if (!actor || !['owner', 'admin'].includes(actorRole) || actorRole !== req.user.role) {
      throw new AccountError(403, 'Owner or admin access required');
    }
    if (actor.cutoff_us != null && (req.user.issued_at_us !== undefined
      ? BigInt(req.user.issued_at_us) <= BigInt(actor.cutoff_us)
      : BigInt(req.user.iat) <= BigInt(actor.cutoff_us) / 1000000n)) {
      throw new AccountError(401, 'Session changed. Please log in again.');
    }
    if (!target) throw new AccountError(404, 'Not found');
    const targetRole = auth.normalizeRole(target.role);
    if (!targetRole || targetRole === 'superadmin') throw new AccountError(403, 'Cannot manage this account');
    if (targetRole === 'owner' && target.id !== actor.id) throw new AccountError(403, 'Cannot modify another owner');
    const result = await mutate(client, target, targetRole);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { discard = rollbackError; }
    throw error;
  } finally { client.release(discard); }
}

function disallowAssistant(req, res, next) {
  if (req.user?.role === 'assistant') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  return next();
}

router.get('/me', auth, async (req, res) => {
  try {
    const user = await dbGet('SELECT id, name, email, phone, role FROM users WHERE id = $1', [req.user.id]);
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/me', auth, async (req, res) => {
  try {
    const { name, phone } = req.body || {};
    const fields = [];
    const vals = [];

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ error: 'name cannot be empty' });
      fields.push('name');
      vals.push(String(name).trim());
    }
    if (phone !== undefined) {
      fields.push('phone');
      vals.push(phone || null);
    }

    if (!fields.length) return res.status(400).json({ error: 'No valid fields to update' });
    vals.push(req.user.id);
    const setClauses = fields.map((f, i) => `${f} = $${i + 1}`).join(', ');
    await dbRun(`UPDATE users SET ${setClauses} WHERE id = $${fields.length + 1}`, vals);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/', auth, requireAdmin, disallowAssistant, async (req, res) => {
  try {
    const users = await dbAll(`
      SELECT u.id, u.name, u.email, u.phone, u.role, u.customer_id, u.created_at,
             c.name as customer_name
      FROM users u
      LEFT JOIN customers c ON c.id = u.customer_id
      WHERE u.shop_id = $1
      ORDER BY CASE u.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'employee' THEN 3 WHEN 'staff' THEN 4 WHEN 'assistant' THEN 5 ELSE 6 END, u.name
    `, [req.user.shop_id]);
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', auth, requireAdmin, disallowAssistant, async (req, res) => {
  try {
    const { name, email, password, role, customer_id } = req.body;
    if (!name?.trim() || !email?.trim() || !password) return res.status(400).json({ error: 'name, email, password required' });
    const validRoles = ['admin', 'employee', 'staff', 'assistant'];
    if (!validRoles.includes(role)) return res.status(400).json({ error: `role must be one of: ${validRoles.join(', ')}` });

    const existing = await dbGet('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) return res.status(409).json({ error: 'Email already in use' });
    if (customer_id) {
      const customer = await dbGet('SELECT id FROM customers WHERE id = $1 AND shop_id = $2', [customer_id, req.user.shop_id]);
      if (!customer) return res.status(400).json({ error: 'Invalid customer_id for this shop' });
    }

    const id = uuidv4();
    await dbRun(
      'INSERT INTO users (id, shop_id, name, email, password_hash, role, customer_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, req.user.shop_id, name.trim(), email.trim().toLowerCase(), bcrypt.hashSync(password, 10), role, customer_id || null]
    );
    res.status(201).json(await dbGet('SELECT id, name, email, phone, role, customer_id, created_at FROM users WHERE id = $1', [id]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/assistant', auth, requireAdmin, disallowAssistant, async (req, res) => {
  try {
    const { name, email, password } = req.body || {};
    if (!name?.trim() || !email?.trim() || !password) {
      return res.status(400).json({ error: 'name, email, password required' });
    }

    const existing = await dbGet('SELECT id FROM users WHERE email = $1', [email.trim().toLowerCase()]);
    if (existing) return res.status(409).json({ error: 'Email already in use' });

    const id = uuidv4();
    await dbRun(
      'INSERT INTO users (id, shop_id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, req.user.shop_id, name.trim(), email.trim().toLowerCase(), bcrypt.hashSync(password, 10), 'assistant']
    );

    const assistant = await dbGet(
      'SELECT id, name, email, phone, role, customer_id, created_at FROM users WHERE id = $1',
      [id]
    );
    return res.status(201).json(assistant);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/:userId/reset-password', auth, requireAdmin, disallowAssistant, async (req, res) => {
  try {
    const { password } = accountInput({ password: req.body?.password });
    await withAccounts(req, req.params.userId, async (client, target) => {
      // A1 protects target authority here; reset-wide revocation/token lifecycle is A2.
      const result = await client.query('UPDATE users SET password_hash = $1 WHERE id = $2 AND shop_id = $3',
        [await bcrypt.hash(password, 10), target.id, req.user.shop_id]);
      if (result.rowCount !== 1) throw new AccountError(409, 'Account changed');
    });
    return res.json({ message: 'Password reset successfully' });
  } catch (err) {
    return accountError(res, err);
  }
});

router.put('/:id', auth, requireAdmin, disallowAssistant, async (req, res) => {
  try {
    const updates = accountInput(req.body);
    const user = await withAccounts(req, req.params.id, async (client, target, targetRole) => {
      const fields = [], vals = [];
      let revoke = false;
      const set = (field, value) => { vals.push(value); fields.push(`${field} = $${vals.length}`); };
      if (updates.role !== undefined && updates.role !== targetRole) {
        // No ownership transfer or self-demotion, even when another owner exists.
        if (targetRole === 'owner') throw new AccountError(403, 'Cannot change the owner role');
        if (!managedRoles.includes(updates.role)) throw new AccountError(403, 'Cannot grant this role');
        set('role', updates.role); revoke = true;
      }
      for (const field of ['name', 'phone', 'email']) {
        if (updates[field] !== undefined && updates[field] !== target[field]) {
          set(field, updates[field]);
          if (field === 'email') revoke = true;
        }
      }
      if (updates.password !== undefined && !await bcrypt.compare(updates.password, target.password_hash)) {
        set('password_hash', await bcrypt.hash(updates.password, 10)); revoke = true;
      }
      if (revoke) {
        // Same DB-clock/monotonic microsecond contract as auth/logout-all. Both
        // rows are already locked; credentials, role and cutoff commit together.
        // to_char returns TEXT, which cannot be assigned as an expression to a
        // TIMESTAMPTZ column. Bind its exact string so the destination supplies
        // the parameter type in either supported schema; never round via Date.
        const { rows: [cutoff] } = await client.query(`SELECT to_char(
          GREATEST(revoke_all_before::timestamptz, clock_timestamp()) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
          FROM users WHERE id = $1 AND shop_id = $2`, [target.id, req.user.shop_id]);
        if (!cutoff) throw new AccountError(409, 'Account changed');
        set('revoke_all_before', cutoff.value);
      }
      if (fields.length) {
        vals.push(target.id, req.user.shop_id);
        const result = await client.query(`UPDATE users SET ${fields.join(', ')}
          WHERE id = $${vals.length - 1} AND shop_id = $${vals.length}
          RETURNING ${publicUserColumns}`, vals);
        if (result.rowCount !== 1) throw new AccountError(409, 'Account changed');
        return result.rows[0];
      }
      // An unchanged owner role from the edit form is a no-op, never a grant.
      return (await client.query(`SELECT ${publicUserColumns} FROM users WHERE id = $1 AND shop_id = $2`,
        [target.id, req.user.shop_id])).rows[0];
    });
    res.json(user);
  } catch (err) {
    return accountError(res, err);
  }
});

router.post('/portal-access', auth, requireAdmin, disallowAssistant, async (req, res) => {
  return res.status(410).json({
    error: 'Customer portal accounts are retired. Send tracking and payment links instead.',
  });
});

router.delete('/:id', auth, requireAdmin, disallowAssistant, async (req, res) => {
  try {
    await withAccounts(req, req.params.id, async (client, target, targetRole) => {
      if (target.id === req.user.id) throw new AccountError(400, 'Cannot delete your own account');
      if (targetRole === 'owner') throw new AccountError(403, 'Cannot delete the shop owner');
      // A missing persisted account invalidates its sessions; no pre-delete cutoff write.
      const result = await client.query('DELETE FROM users WHERE id = $1 AND shop_id = $2', [target.id, req.user.shop_id]);
      if (result.rowCount !== 1) throw new AccountError(409, 'Account changed');
    });
    res.json({ ok: true });
  } catch (err) {
    return accountError(res, err);
  }
});

module.exports = router;
