const jwt = require('jsonwebtoken');
const { randomUUID } = require('crypto');
const { dbGet } = require('../db');

const STAFF_ROLES = new Set(['owner', 'admin', 'assistant', 'staff', 'employee', 'technician', 'superadmin']);
const isId = (value) => typeof value === 'string' && value.length > 0 && value.trim() === value;
const normalizeRole = value => typeof value === 'string'
  && (STAFF_ROLES.has(value.toLowerCase()) || value.toLowerCase() === 'customer') ? value.toLowerCase() : null;
// Canonical positive integer microseconds since Unix epoch, bounded to year 9999.
// Strings/BigInt preserve every PostgreSQL microsecond; never pass cutoffs through Date.
function micros(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,17}$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= 253402300799999999n ? parsed : null;
}
function invalidSession() {
  return Object.assign(new Error('Session changed or revoked. Please log in again.'), { code: 'AUTH_SESSION_INVALID' });
}
function validActorClaim(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return false;
  if (!Object.keys(actor).every(key => ['jti', 'iat', 'exp', 'issued_at_us'].includes(key))) return false;
  return validClaims({ ...actor, id: 'actor', role: 'superadmin', shop_id: null });
}
function validClaims(claims) {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return false;
  if (!['id', 'jti', 'role', 'shop_id', 'iat', 'exp'].every(key => Object.hasOwn(claims, key))) return false;
  const role = normalizeRole(claims.role);
  const precise = Object.hasOwn(claims, 'issued_at_us');
  const issued = precise ? micros(claims.issued_at_us) : null;
  return isId(claims.id) && isId(claims.jti) && role !== null
    && (isId(claims.shop_id) || (role !== 'customer' && claims.shop_id === null))
    && (claims.customer_id == null || isId(claims.customer_id))
    && Number.isSafeInteger(claims.iat) && claims.iat > 0
    && Number.isSafeInteger(claims.exp) && claims.exp > claims.iat
    && (!precise || (issued !== null && issued / 1000000n === BigInt(claims.iat)))
    && (claims.support_impersonation === undefined
      ? claims.impersonated_by === undefined && claims.support_actor === undefined
      : claims.support_impersonation === true && isId(claims.impersonated_by) && role !== 'superadmin'
        && (claims.support_actor === undefined ? !precise
          : validActorClaim(claims.support_actor) && claims.support_actor.iat <= claims.iat
            && (!precise || !Object.hasOwn(claims.support_actor, 'issued_at_us')
              || micros(claims.support_actor.issued_at_us) <= issued)));
}
async function sessionAccount(id) {
  return dbGet(`SELECT id, role, shop_id, to_jsonb(users)->>'customer_id' AS customer_id,
    (EXTRACT(EPOCH FROM revoke_all_before::timestamptz) * 1000000)::bigint::text AS cutoff_us,
    (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint::text AS now_us
    FROM users WHERE id = $1`, [id]);
}
function sessionTimeAllowed(claims, account) {
  const now = micros(account.now_us);
  const cutoff = account.cutoff_us == null ? null : micros(account.cutoff_us);
  if (now === null || (account.cutoff_us != null && cutoff === null)) throw Error('Invalid database session clock');
  if (BigInt(claims.iat) > now / 1000000n || BigInt(claims.exp) <= now / 1000000n) return false;
  if (Object.hasOwn(claims, 'issued_at_us')) {
    const issued = micros(claims.issued_at_us);
    return issued !== null && issued <= now && (cutoff === null || issued > cutoff);
  }
  // Explicit legacy fallback: overlapping cutoff seconds are ambiguous and require relogin.
  return cutoff === null || BigInt(claims.iat) > cutoff / 1000000n;
}
function sameAccount(user, claims) {
  return user && user.id === claims.id && normalizeRole(user.role) === normalizeRole(claims.role)
    && normalizeRole(user.role) !== null && user.shop_id === claims.shop_id
    && (user.customer_id ?? null) === (claims.customer_id ?? null);
}
async function authenticateToken(token, onSignatureVerified) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  onSignatureVerified?.();
  if (!validClaims(decoded)) throw invalidSession();
  const user = await sessionAccount(decoded.id);
  if (!sameAccount(user, decoded)) throw invalidSession();
  const revoked = await dbGet('SELECT id FROM revoked_tokens WHERE token_jti = $1', [decoded.jti]);
  if (revoked || !sessionTimeAllowed(decoded, user)) throw invalidSession();
  if (decoded.support_impersonation) {
    const actor = await sessionAccount(decoded.impersonated_by);
    if (!actor || normalizeRole(actor.role) !== 'superadmin' || !sessionTimeAllowed(decoded, actor)) throw invalidSession();
    if (decoded.support_actor && (!sessionTimeAllowed(decoded.support_actor, actor)
      || await dbGet('SELECT id FROM revoked_tokens WHERE token_jti = $1', [decoded.support_actor.jti]))) throw invalidSession();
  }
  return { user: { ...user, role: normalizeRole(user.role) }, decoded };
}

// All actual staff/support issuers share this clock and account-binding contract.
// Read actual DB time again on ties/backwards clock movement; never fabricate an epsilon.
async function issueSessionToken(user, actorToken) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const actor = actorToken ? await authenticateToken(actorToken) : null;
    if (actor && (actor.user.role !== 'superadmin' || actor.decoded.support_impersonation)) throw invalidSession();
    const current = await sessionAccount(user.id);
    if (!sameAccount(current, user)) throw invalidSession();
    const issued = micros(current.now_us);
    if (issued === null) throw Error('Invalid database session clock');
    const payload = { id: current.id, shop_id: current.shop_id, role: normalizeRole(current.role),
      jti: randomUUID(), iat: Number(issued / 1000000n), issued_at_us: current.now_us };
    payload.exp = payload.iat + 604800;
    if (current.customer_id != null) payload.customer_id = current.customer_id;
    if (actor) {
      payload.support_impersonation = true;
      payload.impersonated_by = actor.user.id;
      payload.support_actor = { jti: actor.decoded.jti, iat: actor.decoded.iat, exp: actor.decoded.exp };
      if (Object.hasOwn(actor.decoded, 'issued_at_us')) payload.support_actor.issued_at_us = actor.decoded.issued_at_us;
    }
    if (actor && (BigInt(actor.decoded.iat) > issued / 1000000n
      || (Object.hasOwn(actor.decoded, 'issued_at_us') && micros(actor.decoded.issued_at_us) > issued))) continue;
    if (!validClaims(payload)) throw invalidSession();
    // Actor was read earlier; compare its cutoff only, not its earlier clock sample.
    const actorCutoff = actor?.user.cutoff_us == null ? null : micros(actor.user.cutoff_us);
    if (sessionTimeAllowed(payload, current) && (!actor || actorCutoff === null || issued > actorCutoff)) {
      return jwt.sign(payload, process.env.JWT_SECRET, { algorithm: 'HS256' });
    }
  }
  throw invalidSession();
}
function isCustomerPortalRead(req) {
  return req.method === 'GET' && req.baseUrl === '/api/portal'
    && ['/my-ros', '/shop'].includes(req.route?.path) && req.path === req.route.path;
}
function isAccountRecovery(req) {
  return req.baseUrl === '/api/auth' && req.path === req.route?.path
    && ((req.method === 'GET' && req.route.path === '/me')
      || (req.method === 'POST' && ['/logout', '/logout-all'].includes(req.route.path)));
}
async function auth(req, res, next, optional = false) {
  const reject = (status, error) => {
    if (optional) {
      delete req.user;
      return next();
    }
    return res.status(status).json({ error });
  };
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return reject(401, 'Unauthorized');
  let signatureVerified = false;
  try {
    const { user, decoded } = await authenticateToken(authorization.slice(7), () => { signatureVerified = true; });
    // Optional public intake establishes identity only. Staff/portal route gates
    // still apply to required auth; prospect policy rechecks persisted membership.
    if (!optional && user.shop_id === null && user.role !== 'superadmin' && !isAccountRecovery(req)) {
      return res.status(403).json({ error: 'Shop membership required' });
    }
    if (!optional && user.role === 'customer') {
      if (!isCustomerPortalRead(req)) return res.status(403).json({ error: 'Staff access required' });
      if (!isId(user.customer_id) || !await dbGet(
        'SELECT id FROM customers WHERE id = $1 AND shop_id = $2', [user.customer_id, user.shop_id]
      )) return res.status(401).json({ error: 'Customer profile is unavailable' });
    }
    req.user = {
      id: user.id, role: user.role, shop_id: user.shop_id, customer_id: user.customer_id ?? null,
      jti: decoded.jti, iat: decoded.iat, exp: decoded.exp,
    };
    if (decoded.issued_at_us !== undefined) req.user.issued_at_us = decoded.issued_at_us;
    if (decoded.support_impersonation) {
      req.user.support_impersonation = true;
      req.user.impersonated_by = decoded.impersonated_by;
    }
    return next();
  } catch (error) {
    if (error.code !== 'AUTH_SESSION_INVALID' && !(error instanceof jwt.JsonWebTokenError)) {
      // Do not hide unexpected DB failures or interpret them as a missing optional column.
      // A signed caller's verification-store failure must not become an ordinary
      // prospect alert. Intake remains tolerant while notification policy closes.
      if (optional && signatureVerified) req.prospectIdentityUnavailable = true;
      if (!optional) console.error('[auth] Session verification unavailable:', error.code || error.name);
      return reject(503, 'Session verification unavailable');
    }
    return reject(401, 'Invalid token');
  }
}
module.exports = auth;
module.exports.optional = (req, res, next) => auth(req, res, next, true);
module.exports.issueSessionToken = issueSessionToken;
module.exports.normalizeRole = normalizeRole;
