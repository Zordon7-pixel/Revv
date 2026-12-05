const { hasConfirmedSmsConsent, consentMutation } = require('../services/customerConsent');
const router = require('express').Router();
const { pool, dbGet, dbAll, dbRun } = require('../db');
const auth = require('../middleware/auth');
const { selectedEconomics, redactSelectedRO, redactROs, redactRO, summarizeEconomics, aggregateMetadata } = require('../services/panelEstimatorEconomics');
const { ROLE_RANK, getRoleRank, requireAdmin, requireTechnician } = require('../middleware/roles');
const { calculatePersistedProfit, calculatePersistedTrueProfit } = require('../services/profit');
const { isPaidStatus, roundToIntCents, dollarsToCents } = require('../services/roMoney');
const { withLockedRo, getPaymentBalance, reconcileLocked, PaymentError } = require('../services/paymentReservations');
const { sendSMS, isConfiguredForShop } = require('../services/sms');
const { sendMail } = require('../services/mailer');
const { statusChangeEmail } = require('../services/emailTemplates');
const { recordOwnerActivity } = require('../services/ownerActivity');
const { createNotification } = require('../services/notifications');
const { calculateDeliveryFeeBreakdown, toMoney } = require('../services/deliveryFees');
const {
  createPaymentCheckoutLinkForRo,
  ensureTrackingToken,
  sendClosedPaidInvoiceEmail,
} = require('../services/customerBilling');
const { syncInvoiceForRo } = require('../services/quickbooks');
const { sendCustomerOptInConfirmation } = require('../services/customerOptInConfirmation');
const roLimitGuard = require('../middleware/roLimitGuard');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { insuranceOcrLimiter } = require('./insuranceOcr');

const assertOrdinaryShop = shopId => require('../services/shopPolicy').assertExternalEffectsAllowed(shopId);
const excludedPolicy = (res, error) => res.status(error.reason === 'INTERNAL_TEST_SHOP' ? 409 : 503)
  .json({ error: error.reason, excluded: true });

const STATUSES = ['intake','estimate','approval','parts','repair','paint','qc','delivery','closed','total_loss','siu_hold'];
const NORMAL_WORKFLOW_STATUSES = ['intake','estimate','approval','parts','repair','paint','qc','delivery','closed'];
// Simple: status update + ready for pickup only. No approval/estimate SMS.
const STATUS_SMS_LABELS = {
  repair: 'In Progress',
  'in-progress': 'In Progress',
  ready: 'Ready for Pickup',
  delivery: 'Ready for Pickup',
};
const SMS_STATUSES = new Set(Object.keys(STATUS_SMS_LABELS));
const { panelPublicHandler, noStore: approvalNoStore, publicError: approvalError, publicRequestError, respondLegacyApproval } = require('../services/panelEstimatorApproval');
const publicTokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Try again in 15 minutes.' },
});

const PANEL_PATTERNS = {
  fender: [/\bfender\b/, /\bfndr\b/],
  front_door: [/\bfront\s+door\b/, /\bfrt\s+door\b/, /\bfr\s+door\b/, /\bdoor\s+front\b/],
  rear_door: [/\brear\s+door\b/, /\brr\s+door\b/, /\bdoor\s+rear\b/],
  quarter_panel: [/\bquarter\s+panel\b/, /\bqtr\s+panel\b/, /\bpanel\s+quarter\b/],
  hood: [/\bhood\b/, /\bbonnet\b/],
};

const PANEL_DISPLAY = {
  fender: 'fender',
  front_door: 'front door',
  rear_door: 'rear door',
  quarter_panel: 'quarter panel',
  hood: 'hood',
};

const BLEND_ADJACENCY = [
  { painted: 'front_door', blend: 'fender' },
  { painted: 'fender', blend: 'front_door' },
  { painted: 'rear_door', blend: 'quarter_panel' },
  { painted: 'quarter_panel', blend: 'rear_door' },
  { painted: 'hood', blend: 'fender' },
];

function toBase64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function normalizedPaymentStatus(status, paymentReceived) {
  const normalized = String(status || '').trim().toLowerCase();
  if (normalized) return normalized;
  return paymentReceived ? 'paid' : 'unpaid';
}

async function assertStatusTransitionAllowed(ro, toStatus, actor) {
  if (ro.status === 'siu_hold' && NORMAL_WORKFLOW_STATUSES.includes(toStatus)) {
    return {
      status: 400,
      error: 'This RO is under SIU investigation. Clear the SIU hold before changing status.',
    };
  }

  if (ro.status === 'closed' && toStatus !== 'closed') {
    const actorRoleCheck = String(actor?.role || '').toLowerCase();
    if (!['owner', 'admin'].includes(actorRoleCheck)) {
      return { status: 403, error: 'Only admins can reopen a closed RO' };
    }
  }

  if (toStatus === 'closed' && !isPaidStatus(ro.payment_status)) {
    return { status: 400, error: 'Payment must be received before closing this RO' };
  }

  return null;
}

function shopRoSuffix(shopId) {
  return crypto
    .createHash('sha1')
    .update(String(shopId || ''))
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
}

async function getNextRoNumber(shopId, offset = 0) {
  const year = new Date().getUTCFullYear();
  const maxRow = await dbGet(
    `
      SELECT COALESCE(
        MAX(
          CASE
            WHEN ro_number ~ $2 THEN CAST(SPLIT_PART(ro_number, '-', 3) AS INTEGER)
            ELSE NULL
          END
        ),
        0
      )::int AS n
      FROM repair_orders
      WHERE shop_id = $1
    `,
    [shopId, `^RO-${year}-[0-9]+(-[A-F0-9]{8})?$`]
  );

  const nextNum = (maxRow?.n || 0) + 1 + offset;
  return `RO-${year}-${String(nextNum).padStart(4, '0')}-${shopRoSuffix(shopId)}`;
}

function queueStatusSMS(roId, shopId, toStatus) {
  setImmediate(async () => {
    try {
      const tag = `[SMS] RO ${roId} → ${toStatus}:`;

      if (!SMS_STATUSES.has(toStatus)) {
        console.log(`${tag} skipped — status "${toStatus}" does not trigger SMS`);
        return;
      }

      if (!(await isConfiguredForShop(shopId))) {
        console.warn(`${tag} skipped — Twilio not configured for shop ${shopId}`);
        return;
      }

      const ro = await dbGet(
        `SELECT ro.id, ro.ro_number, ro.payment_status, ro.payment_received,
                v.year, v.make, v.model,
                c.phone AS customer_phone, c.email AS customer_email, c.name AS customer_name,
                c.sms_consent, c.sms_consent_at, c.sms_consent_method, c.sms_consent_by,
                s.name AS shop_name,
                COALESCE(s.sms_notifications_enabled, TRUE) AS sms_notifications_enabled
         FROM repair_orders ro
         LEFT JOIN vehicles v ON v.id = ro.vehicle_id
         LEFT JOIN customers c ON c.id = ro.customer_id AND c.shop_id = ro.shop_id
         LEFT JOIN shops s ON s.id = ro.shop_id
         WHERE ro.id = $1 AND ro.shop_id = $2`,
        [roId, shopId]
      );

      if (!ro?.customer_phone) {
        console.warn(`${tag} skipped — no customer phone on record`);
        return;
      }

      if (!hasConfirmedSmsConsent(ro)) {
        console.log(`${tag} skipped — no confirmed SMS consent`);
        return;
      }

      if (!ro.sms_notifications_enabled) {
        console.log(`${tag} skipped — SMS notifications disabled for this shop`);
        return;
      }

      const trackingToken = await ensureTrackingToken(ro.id, shopId);

      const vehicle = [ro.year, ro.make, ro.model].filter(Boolean).join(' ') || 'your vehicle';
      const shopName = ro.shop_name || 'the shop';
      const trackingLine = trackingToken ? `\nTrack it here: https://revvshop.app/track/${trackingToken}` : '';
      let paymentLine = '';
      if (toStatus === 'ready' && !['paid', 'succeeded'].includes(normalizedPaymentStatus(ro.payment_status, ro.payment_received))) {
        const linkResult = await createPaymentCheckoutLinkForRo({
          roId: ro.id,
          shopId,
          customerEmail: ro.customer_email || null,
          customerName: ro.customer_name || null,
          trackingToken,
        });
        if (linkResult.ok && linkResult.url) {
          paymentLine = `\nPay securely: ${linkResult.url}`;
        }
      }

      const messages = {
        'repair':      `Hi! Your ${vehicle} is now in progress at ${shopName}. We'll keep you updated.${trackingLine}`,
        'in-progress': `Hi! Your ${vehicle} is now in progress at ${shopName}. We'll keep you updated.${trackingLine}`,
        'ready':       `Great news! Your ${vehicle} is ready for pickup at ${shopName}. See you soon! 🎉${paymentLine}`,
        'delivery':    `Hi! Your ${vehicle} has been delivered. Thank you for choosing ${shopName}! 🎉`,
      };

      const message = messages[toStatus];
      if (!message) {
        console.warn(`${tag} skipped — no message template for status "${toStatus}"`);
        return;
      }

      console.log(`${tag} sending`);
      const result = await sendSMS(ro.customer_phone, message, { shopId });
      if (result.ok) {
        console.log(`${tag} sent OK`);
      } else {
        console.warn(`${tag} not sent`);
      }
    } catch (err) {
      console.error(`[SMS] RO ${roId} status notification failed`);
    }
  });
}

function queueQuickBooksSync(roId, shopId) {
  setImmediate(async () => {
    try {
      await require('../services/shopPolicy').assertExternalEffectsAllowed(shopId);
      const qb = await dbGet(
        `SELECT
           COALESCE(quickbooks_sync_enabled, FALSE) AS quickbooks_sync_enabled,
           quickbooks_realm_id,
           quickbooks_refresh_token
         FROM shops
         WHERE id = $1`,
        [shopId]
      );
      if (!qb?.quickbooks_sync_enabled) return;
      if (!qb.quickbooks_realm_id || !qb.quickbooks_refresh_token) return;
      await require('../services/shopPolicy').assertExternalEffectsAllowed(shopId);
      await syncInvoiceForRo(shopId, roId);
    } catch (err) {
      console.error(`[QuickBooks] Auto-sync failed for RO ${roId}:`, err.message);
    }
  });
}

function queueStatusEmail(roId, shopId, toStatus) {
  setImmediate(async () => {
    try {
      // Deny before building a tracking/payment link; the transport checks again
      // after all asynchronous preparation, immediately before external delivery.
      await require('../services/shopPolicy').assertExternalEffectsAllowed(shopId);
      const emailContext = await dbGet(
        `SELECT ro.ro_number, ro.payment_status, ro.payment_received, c.email AS customer_email, c.name AS customer_name,
                COALESCE(c.email_consent, FALSE) AS customer_email_consent,
                COALESCE(c.preferred_contact_method, '') AS preferred_contact_method,
                s.name AS shop_name,
                v.year, v.make, v.model,
                COALESCE(s.email_notifications_enabled, TRUE) AS email_notifications_enabled
         FROM repair_orders ro
         LEFT JOIN customers c ON c.id = ro.customer_id AND c.shop_id = ro.shop_id
         LEFT JOIN shops s ON s.id = ro.shop_id
         LEFT JOIN vehicles v ON v.id = ro.vehicle_id
         WHERE ro.id = $1 AND ro.shop_id = $2`,
        [roId, shopId]
      );
      if (!emailContext?.customer_email) return;
      if (!emailContext.email_notifications_enabled) return;
      if (!emailContext.customer_email_consent) return;

      const portalToken = await ensureTrackingToken(roId, shopId);
      const appUrl = process.env.APP_URL || process.env.PUBLIC_URL || 'https://revvshop.app';
      const portalUrl = portalToken ? `${appUrl}/track/${portalToken}` : null;
      const vehicle = [emailContext.year, emailContext.make, emailContext.model].filter(Boolean).join(' ') || 'Vehicle on file';
      const { subject, html } = statusChangeEmail({
        shopName: emailContext.shop_name || 'Your Repair Shop',
        roNumber: emailContext.ro_number || 'N/A',
        vehicle,
        status: toStatus,
        portalUrl,
      });

      let finalHtml = html;
      // The status API and ready-for-pickup email template use delivery.
      if (['delivery', 'ready'].includes(toStatus) && !['paid', 'succeeded'].includes(normalizedPaymentStatus(emailContext.payment_status, emailContext.payment_received))) {
        await require('../services/shopPolicy').assertExternalEffectsAllowed(shopId);
        const linkResult = await createPaymentCheckoutLinkForRo({
          roId,
          shopId,
          customerEmail: emailContext.customer_email,
          customerName: emailContext.customer_name || null,
          trackingToken: portalToken,
        });
        if (linkResult.ok && linkResult.url) {
          finalHtml += `
            <p style="margin: 18px 0 0;">
              <a href="${linkResult.url}" style="display: inline-block; background: #1d4ed8; color: #ffffff; text-decoration: none; font-weight: 600; padding: 10px 16px; border-radius: 6px;">
                Pay Invoice Securely
              </a>
            </p>
          `;
        }
      }

      sendMail(emailContext.customer_email, subject, finalHtml, shopId).catch((e) => {
        console.error('[Email] status notification failed:', e.message);
      });
    } catch (err) {
      console.error('[Email] queueStatusEmail failed:', err.message);
    }
  });
}

async function queueClosedReviewEmail(roId) {
  try {
    const reviewContext = await dbGet(
      `SELECT ro.id, ro.shop_id, ro.status, ro.updated_at, c.email AS customer_email, s.name AS shop_name
       FROM repair_orders ro
       LEFT JOIN customers c ON c.id = ro.customer_id
       LEFT JOIN shops s ON s.id = ro.shop_id
       WHERE ro.id = $1`,
      [roId]
    );
    if (!reviewContext || reviewContext.status !== 'closed' || !reviewContext.customer_email) return;

    const closedAtMs = reviewContext.updated_at ? new Date(reviewContext.updated_at).getTime() : Date.now();
    const tokenPayload = {
      ro_id: roId,
      shop_id: reviewContext.shop_id,
      exp: closedAtMs + (72 * 60 * 60 * 1000),
    };
    const payloadPart = toBase64Url(JSON.stringify(tokenPayload));
    const signaturePart = toBase64Url(
      crypto.createHmac('sha256', process.env.JWT_SECRET).update(payloadPart).digest()
    );
    const token = `${payloadPart}.${signaturePart}`;
    const appUrl = process.env.APP_URL || 'https://revvshop.app';
    const reviewLink = `${appUrl}/review/${token}`;
    const shopName = reviewContext.shop_name || 'our shop';

    const html = `
      <p>Thank you for choosing ${shopName}.</p>
      <p>We would love your feedback on your recent repair experience.</p>
      <p style="margin: 24px 0;">
        <a href="${reviewLink}" style="font-size: 22px; font-weight: 700; color: #ffffff; background: #4f46e5; padding: 12px 18px; border-radius: 10px; text-decoration: none;">
          Leave a Star Rating
        </a>
      </p>
      <p>This link expires in 72 hours.</p>
    `;
    await sendMail(
      reviewContext.customer_email,
      `How was your experience at ${shopName}?`,
      html,
      reviewContext.shop_id
    ).catch((e) => console.error('[Email] review request failed:', e.message));
  } catch (err) {
    console.error(`[Email] Review request failed for RO ${roId}:`, err.message);
  }
}

async function notifyUsersByRole(shopId, roles, type, title, body, roId) {
  try {
    const users = await dbAll(
      'SELECT id FROM users WHERE shop_id = $1 AND role = ANY($2::text[])',
      [shopId, roles]
    );
    await Promise.all(users.map((user) => createNotification(shopId, user.id, type, title, body, roId)));
  } catch (err) {
    console.error('[Notification] Role delivery failed:', err.message);
  }
}

function notifyStatusChange(shopId, ro, toStatus) {
  const body = `RO #${ro.ro_number || 'N/A'} status changed to "${toStatus}"`;
  if (ro.assigned_to) {
    createNotification(shopId, ro.assigned_to, 'status_change', 'RO Status Updated', body, ro.id).catch(() => {});
  }
  notifyUsersByRole(shopId, ['owner'], 'status_change', 'RO Status Updated', body, ro.id).catch(() => {});
}

function normalizeSupplementStatus(value) {
  const allowed = ['none', 'requested', 'pending', 'approved', 'denied', 'withdrawn'];
  if (!value) return null;
  const normalized = String(value).trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : null;
}

function normalizeLedgerSupplementStatus(value, fallback = 'requested') {
  const normalized = normalizeSupplementStatus(value);
  if (!normalized || normalized === 'none') return fallback;
  return normalized;
}

async function recomputeSupplementLedgerTotals(roId, shopId) {
  const totals = await dbGet(
    `SELECT
       COALESCE(ro.insurance_approved_amount, 0)::bigint AS insurance_approved_amount,
       COALESCE(SUM(
         CASE
           WHEN LOWER(COALESCE(s.status, '')) IN ('requested', 'pending', 'approved')
           THEN COALESCE(s.amount_cents, ROUND(COALESCE(s.amount, 0) * 100)::int, 0)
           ELSE 0
         END
       ), 0)::bigint AS supplement_total_cents
     FROM repair_orders ro
     LEFT JOIN ro_supplements s
       ON s.ro_id::text = ro.id::text
      AND s.shop_id::text = ro.shop_id::text
     WHERE ro.id::text = $1::text
       AND ro.shop_id::text = $2::text
     GROUP BY ro.insurance_approved_amount`,
    [roId, shopId]
  );

  if (!totals) return null;

  const latest = await dbGet(
    `SELECT id, amount_cents, amount, status, notes
     FROM ro_supplements
     WHERE ro_id::text = $1::text
       AND shop_id::text = $2::text
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [roId, shopId]
  );

  const latestAmount = latest
    ? Number(latest.amount_cents ?? Math.round(Number(latest.amount || 0) * 100))
    : null;
  const latestStatus = latest ? normalizeLedgerSupplementStatus(latest.status) : 'none';
  const latestNotes = latest?.notes || null;
  const totalInsurerOwed = Number(totals.insurance_approved_amount || 0) + Number(totals.supplement_total_cents || 0);
  const now = new Date().toISOString();

  await dbRun(
    `UPDATE repair_orders
     SET supplement_status = $1,
         supplement_amount = $2,
         supplement_notes = $3,
         total_insurer_owed = $4,
         updated_at = $5
     WHERE id::text = $6::text AND shop_id::text = $7::text`,
    [latestStatus, latestAmount, latestNotes, totalInsurerOwed, now, roId, shopId]
  );

  return {
    supplement_status: latestStatus,
    supplement_amount: latestAmount,
    supplement_notes: latestNotes,
    insurance_approved_amount: Number(totals.insurance_approved_amount || 0),
    total_insurer_owed: totalInsurerOwed,
  };
}

function cleanText(value, max = 255) {
  const next = String(value || '').trim();
  return next ? next.slice(0, max) : null;
}

function cleanYear(value) {
  const next = Number.parseInt(value, 10);
  const currentYear = new Date().getUTCFullYear() + 1;
  return Number.isFinite(next) && next >= 1900 && next <= currentYear ? next : null;
}

function normalizeMoney(value, fallback = 0) {
  const n = Number(String(value ?? '').replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : fallback;
}

function normalizeImportedEstimateItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .slice(0, 300)
    .map((item) => {
      const type = String(item?.type || '').trim().toLowerCase();
      const description = cleanText(item?.description, 500);
      if (!description) return null;
      const quantity = normalizeMoney(item?.quantity, 1);
      const unitPrice = normalizeMoney(item?.unit_price, 0);
      return {
        type: ['labor', 'parts', 'sublet', 'other'].includes(type) ? type : 'other',
        description,
        quantity: quantity > 0 ? quantity : 1,
        unit_price: unitPrice >= 0 ? unitPrice : 0,
        operation_code: cleanText(item?.operation_code, 40),
        labor_units: item?.labor_units === null || item?.labor_units === undefined
          ? null
          : normalizeMoney(item.labor_units, null),
        part_type: cleanText(item?.part_type, 80),
        part_number: cleanText(item?.part_number, 120),
      };
    })
    .filter(Boolean);
}

function operationTypeForImportedItem(item) {
  const text = `${item.operation_code || ''} ${item.description || ''}`.toLowerCase();
  if (item.type === 'sublet') return 'general';
  if (/\bpaint|refn|refinish|blend|blnd\b/.test(text)) return 'paint';
  if (/\bglass|windshield|lamp|light\b/.test(text)) return 'glass';
  if (/\bmechanical|align|alignment|suspension|wheel\b/.test(text)) return 'mechanical';
  if (/\bassembly|reassembl|rni|r\s*&\s*i|r\/i\b/.test(text)) return 'assembly';
  return item.type === 'labor' ? 'body' : 'general';
}

function importedItemNotes(item) {
  const notes = [];
  if (item.operation_code) notes.push(`Operation: ${item.operation_code}`);
  if (item.part_type) notes.push(`Part type: ${item.part_type}`);
  if (item.part_number) notes.push(`Part number: ${item.part_number}`);
  return notes.length ? notes.join(' | ') : null;
}

async function getEstimateSummaryForRo(roId, shopId, queryOne = dbGet) {
  const row = await queryOne(
    `SELECT
       COALESCE(SUM(total), 0) AS subtotal,
       COALESCE(SUM(CASE WHEN type = 'labor' THEN total ELSE 0 END), 0) AS labor_total,
       COALESCE(SUM(CASE WHEN type = 'parts' THEN total ELSE 0 END), 0) AS parts_total,
       COALESCE(SUM(CASE WHEN type = 'sublet' THEN total ELSE 0 END), 0) AS sublet_total,
       COALESCE(SUM(CASE WHEN taxable THEN total ELSE 0 END), 0) AS taxable_subtotal,
       COUNT(*)::int AS line_count
     FROM estimate_line_items
     WHERE ro_id = $1 AND shop_id = $2`,
    [roId, shopId]
  );
  const shop = await queryOne('SELECT COALESCE(tax_rate, 0) AS tax_rate FROM shops WHERE id = $1', [shopId]);
  const taxRate = normalizeMoney(shop?.tax_rate, 0);
  const taxableSubtotal = normalizeMoney(row?.taxable_subtotal, 0);
  const tax = taxableSubtotal * taxRate;
  return {
    parts_cost: normalizeMoney(row?.parts_total, 0),
    labor_cost: normalizeMoney(row?.labor_total, 0),
    sublet_cost: normalizeMoney(row?.sublet_total, 0),
    tax,
    total: normalizeMoney(row?.subtotal, 0) + tax,
    line_count: Number.parseInt(row?.line_count, 10) || 0,
  };
}

async function syncImportedRoFinancials(roId, shopId, queryOne = dbGet, queryRun = dbRun, readRows = dbAll) {
  const current = await queryOne(
    `SELECT id, deductible_waived, referral_fee, goodwill_repair_cost
     FROM repair_orders
     WHERE id = $1 AND shop_id = $2`,
    [roId, shopId]
  );
  if (!current) return null;
  const summary = await getEstimateSummaryForRo(roId, shopId, queryOne);
  const profit = await calculatePersistedProfit({ ...current, ...summary, id: roId, shop_id: shopId }, readRows);
  await queryRun(
    `UPDATE repair_orders
     SET parts_cost = $1,
         labor_cost = $2,
         sublet_cost = $3,
         tax = $4,
         total = $5,
         estimate_amount = $6,
         true_profit = $7,
         updated_at = NOW()
     WHERE id = $8 AND shop_id = $9`,
    [
      summary.parts_cost,
      summary.labor_cost,
      summary.sublet_cost,
      summary.tax,
      summary.total,
      summary.total,
      normalizeMoney(profit?.trueProfit, 0),
      roId,
      shopId,
    ]
  );
  return summary;
}

function normalizeLineText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9&/\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesAny(text, patterns) {
  return patterns.some((pattern) => pattern.test(text));
}

function detectSide(text) {
  if (matchesAny(text, [/\bleft\b/, /\blt\b/, /\blh\b/, /\bdriver'?s?\b/])) return 'left';
  if (matchesAny(text, [/\bright\b/, /\brt\b/, /\brh\b/, /\bpassenger'?s?\b/])) return 'right';
  return null;
}

function detectPanels(text) {
  return Object.entries(PANEL_PATTERNS)
    .filter(([, patterns]) => matchesAny(text, patterns))
    .map(([panel]) => panel);
}

function panelLabel(panel, side) {
  const base = PANEL_DISPLAY[panel] || panel;
  return side ? `${side} ${base}` : base;
}

function titleCase(text) {
  return String(text || '')
    .split(' ')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function summarizeAudit(flags) {
  return flags.reduce(
    (acc, flag) => {
      const key = String(flag.priority || '').toLowerCase();
      if (key === 'high') acc.high += 1;
      else if (key === 'medium') acc.medium += 1;
      else acc.low += 1;
      return acc;
    },
    { high: 0, medium: 0, low: 0 }
  );
}

function runSupplementAudit(lineItems) {
  const flags = [];
  const normalizedItems = (lineItems || []).map((item) => {
    const text = normalizeLineText(item.description);
    const side = detectSide(text);
    const panels = detectPanels(text);
    const isLabor = String(item.type || '').toLowerCase() === 'labor';
    const hours = Number(item.quantity);
    return {
      ...item,
      text,
      side,
      panels,
      isLabor,
      hours: Number.isFinite(hours) ? hours : 0,
    };
  });

  const blendTargets = new Set();
  const paintedPanels = [];
  const seenPaintedPanels = new Set();
  let hasGenericBlendLine = false;

  for (const item of normalizedItems) {
    const isBlend = /\bblend\b/.test(item.text);
    if (isBlend && item.panels.length === 0) hasGenericBlendLine = true;
    if (isBlend) {
      for (const panel of item.panels) {
        blendTargets.add(`${panel}:${item.side || 'any'}`);
      }
    }

    const isPaintedPanel =
      item.panels.length > 0
      && !isBlend
      && /\b(paint|refinish|refin|prime|clear\s*coat|base\s*coat)\b/.test(item.text);

    if (!isPaintedPanel) continue;
    for (const panel of item.panels) {
      const key = `${panel}:${item.side || 'any'}`;
      if (seenPaintedPanels.has(key)) continue;
      seenPaintedPanels.add(key);
      paintedPanels.push({ panel, side: item.side, source: item.description });
    }
  }

  const hasBlendForPanel = (panel, side) => {
    if (blendTargets.has(`${panel}:${side || 'any'}`)) return true;
    if (side && blendTargets.has(`${panel}:any`)) return true;
    return hasGenericBlendLine;
  };

  const missingBlendKeys = new Set();
  for (const painted of paintedPanels) {
    const adjacency = BLEND_ADJACENCY.filter((pair) => pair.painted === painted.panel);
    for (const pair of adjacency) {
      if (hasBlendForPanel(pair.blend, painted.side)) continue;
      const dedupeKey = `${painted.panel}:${painted.side || 'any'}->${pair.blend}`;
      if (missingBlendKeys.has(dedupeKey)) continue;
      missingBlendKeys.add(dedupeKey);
      const blendPanel = titleCase(panelLabel(pair.blend, painted.side));
      const paintedPanel = panelLabel(painted.panel, painted.side);
      flags.push({
        priority: 'HIGH',
        category: 'blend',
        description: `Missing blend on ${panelLabel(pair.blend, painted.side)} — adjacent to painted ${paintedPanel}`,
        supplementLanguage: `Add blend operation: ${blendPanel} — 0.5hr blend per CCC guidelines.`,
      });
    }
  }

  const hasRI = (text) => /\br\s*&\s*i\b|\br\s+and\s+i\b|\bremove\s*(and|&)\s*install\b|\bremove\/install\b/.test(text);
  const hasRR = (text) => /\br\s*&\s*r\b|\br\s+and\s+r\b|\bremove\s*(and|&)\s*replace\b|\bremove\/replace\b/.test(text);

  for (const item of normalizedItems) {
    if (!item.isLabor || item.hours <= 0) continue;

    const addLaborFlag = (opLabel, minimum) => {
      if (item.hours >= minimum) return;
      flags.push({
        priority: 'MEDIUM',
        category: 'labor',
        description: `${opLabel} underwritten at ${item.hours.toFixed(1)}h (minimum ${minimum.toFixed(1)}h)`,
        supplementLanguage: `Increase labor allowance: ${opLabel} to ${minimum.toFixed(1)}h minimum per CCC/Mitchell guidelines.`,
      });
    };

    if (hasRI(item.text) && /\bbumper\b/.test(item.text) && /\bcover\b/.test(item.text)) {
      addLaborFlag('R&I bumper cover', 1.5);
    }
    if (/\bblend\b/.test(item.text) && (item.panels.length > 0 || /\badjacent\s+panel\b/.test(item.text))) {
      addLaborFlag('Blend adjacent panel', 0.5);
    }
    if (hasRR(item.text) && /\bdoor\b/.test(item.text)) {
      addLaborFlag('R&R door', 2.5);
    }
    if (/\bstructural\b/.test(item.text)) {
      addLaborFlag('Structural labor', 3.0);
    }
  }

  for (const item of normalizedItems) {
    const hasRepair = /\brepair\b|\brpr\b/.test(item.text);
    const hasReplace = /\breplace\b|\br\s*&\s*r\b|\br\s+and\s+r\b|\bremove\s*(and|&)\s*replace\b/.test(item.text);
    if (!hasRepair || hasReplace) continue;

    const hasPanel = item.panels.length > 0 || /\bpanel\b/.test(item.text);
    const hasAluminum = /\balumin(?:um|ium)\b|\balu\b/.test(item.text);
    if (hasAluminum && hasPanel) {
      flags.push({
        priority: 'HIGH',
        category: 'repair_replace',
        description: `Aluminum panel written as repair: "${item.description}"`,
        supplementLanguage: 'Replace aluminum panel instead of repair; request OEM replacement procedure and material-specific operations.',
      });
    }

    if (/\bsteering\s+(gear|rack)\b/.test(item.text)) {
      flags.push({
        priority: 'HIGH',
        category: 'repair_replace',
        description: `Steering gear written as repair: "${item.description}"`,
        supplementLanguage: 'Replace steering gear assembly; repair is not acceptable for safety-critical steering components.',
      });
    }

    if (/\bhead\s*lamp\b|\bheadlight\b|\bhead\s*light\b/.test(item.text)) {
      flags.push({
        priority: 'HIGH',
        category: 'repair_replace',
        description: `Headlamp written as repair: "${item.description}"`,
        supplementLanguage: 'Replace headlamp assembly and include required post-install aiming/calibration operations.',
      });
    }
  }

  const adasFeatures = new Set();
  let hasCalibration = false;
  for (const item of normalizedItems) {
    if (/\bcalibrat(?:e|ion|ions|ing)?\b/.test(item.text)) hasCalibration = true;
    if (/\bblind\s*spot\b|\bbsm\b/.test(item.text)) adasFeatures.add('blind spot sensors');
    if (/\blane\s+departure\b|\blane\s+keep\b|\bldw\b|\blka\b/.test(item.text)) adasFeatures.add('lane departure systems');
    if (/\badaptive\s+cruise\b|\bacc\b|\bradar\b/.test(item.text)) adasFeatures.add('adaptive cruise systems');
    if (/\bsurround\s+camera\b|\bsurround\s+view\b|\b360\s*camera\b|\bbird'?s?\s*eye\b/.test(item.text)) adasFeatures.add('surround cameras');
  }
  if (adasFeatures.size > 0 && !hasCalibration) {
    const featureList = Array.from(adasFeatures).join(', ');
    flags.push({
      priority: 'HIGH',
      category: 'adas',
      description: `ADAS components detected (${featureList}) but no calibration line item found`,
      supplementLanguage: `Add ADAS calibration operations for ${featureList} per OEM procedure, including required scan/calibration steps.`,
    });
  }

  return flags;
}

async function ensureRoCommsTable() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS ro_comms (
      id TEXT PRIMARY KEY,
      ro_id TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      user_id TEXT,
      channel TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'outbound',
      summary TEXT NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )
  `);
  await dbRun(`ALTER TABLE ro_comms ADD COLUMN IF NOT EXISTS channel TEXT`).catch(() => {});
  await dbRun(`ALTER TABLE ro_comms ADD COLUMN IF NOT EXISTS direction TEXT`).catch(() => {});
  await dbRun(`ALTER TABLE ro_comms ADD COLUMN IF NOT EXISTS summary TEXT`).catch(() => {});
  await dbRun(`
    UPDATE ro_comms
    SET channel = CASE
      WHEN channel IS NOT NULL THEN channel
      WHEN type = 'text' THEN 'sms'
      WHEN type IN ('call', 'email', 'in-person') THEN type
      ELSE 'call'
    END
  `).catch(() => {});
  await dbRun(`UPDATE ro_comms SET direction = COALESCE(direction, 'outbound')`).catch(() => {});
  await dbRun(`UPDATE ro_comms SET summary = COALESCE(summary, notes, '')`).catch(() => {});
}

async function ensureApprovalLinksTable() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS estimate_approval_links (
      id TEXT PRIMARY KEY,
      ro_id TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      created_by TEXT,
      decline_reason TEXT,
      responded_at TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )
  `);
}

async function enrichRO(ro) {
  if (!ro) return null;
  const enriched = await dbGet(
    `SELECT
       row_to_json(v) AS vehicle,
       CASE WHEN c.id IS NULL THEN NULL ELSE row_to_json(c) END AS customer,
       COALESCE(log_data.log, '[]'::json) AS log,
       COALESCE(parts_data.parts, '[]'::json) AS parts,
       CASE
         WHEN tech.id IS NULL THEN NULL
         ELSE json_build_object('id', tech.id, 'name', tech.name, 'role', tech.role)
       END AS assigned_tech,
       EXISTS (
         SELECT 1
         FROM users portal_user
         WHERE portal_user.customer_id = ro.customer_id
           AND portal_user.shop_id = ro.shop_id
       ) AS has_portal_access
     FROM repair_orders ro
     LEFT JOIN vehicles v ON v.id = ro.vehicle_id
     LEFT JOIN customers c ON c.id = ro.customer_id
     LEFT JOIN users tech ON tech.id = ro.assigned_to
     LEFT JOIN LATERAL (
       SELECT json_agg(l ORDER BY l.created_at ASC) AS log
       FROM job_status_log l
       WHERE l.ro_id = ro.id
     ) log_data ON TRUE
     LEFT JOIN LATERAL (
       SELECT json_agg(p ORDER BY p.created_at ASC) AS parts
       FROM parts_orders p
       WHERE p.ro_id = ro.id
     ) parts_data ON TRUE
     WHERE ro.id = $1`,
    [ro.id]
  );
  const selected = await selectedEconomics(ro.shop_id, [ro.id]);
  const profit = selected.has(String(ro.id)) ? null : await calculatePersistedProfit(ro);
  const assigned_tech = enriched?.assigned_tech || null;
  const vehicle = enriched?.vehicle || null;
  const customer = enriched?.customer
    ? { ...enriched.customer, has_portal_access: !!enriched.has_portal_access }
    : null;
  const log = Array.isArray(enriched?.log) ? enriched.log : [];
  const parts = Array.isArray(enriched?.parts) ? enriched.parts : [];
  if (customer) {
    customer.has_portal_access = !!enriched?.has_portal_access;
  }
  return redactSelectedRO({ ...ro, vehicle, customer, log, parts, profit, assigned_tech }, selected);
}

router.get('/', auth, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const {
      search = '',
      status = '',
      tech_id = '',
      assigned_to = '',
      type = '',
      job_type = '',
      date_from = '',
      date_to = '',
      payment_status = '',
      payment_type = '',
    } = req.query || {};
    const params = [req.user.shop_id];
    const where = ['ro.shop_id = $1'];

    const normalizedSearch = String(search || '').trim();
    const normalizedStatus = String(status || '').trim().toLowerCase();
    const normalizedTechId = String(tech_id || '').trim();
    const normalizedAssignedTo = String(assigned_to || '').trim();
    const actorRole = String(req.user.role || '').toLowerCase();
    const isTechnicianOnly = actorRole === 'technician';
    const canFilterAssignedTo = getRoleRank(actorRole) >= ROLE_RANK.admin || actorRole === 'superadmin';
    const assignedFilter = isTechnicianOnly ? req.user.id : canFilterAssignedTo ? (normalizedTechId || normalizedAssignedTo) : '';
    const normalizedType = String(type || '').trim().toLowerCase();
    const normalizedJobType = String(job_type || '').trim().toLowerCase() || normalizedType;
    const normalizedDateFrom = String(date_from || '').trim();
    const normalizedDateTo = String(date_to || '').trim();
    const normalizedPaymentStatus = String(payment_status || '').trim().toLowerCase();
    const normalizedPaymentType = String(payment_type || '').trim().toLowerCase();
    const normalizedStatusExpr = `COALESCE(NULLIF(LOWER(TRIM(ro.status)), ''), 'intake')`;

    if (normalizedSearch) {
      params.push(`%${normalizedSearch}%`);
      const idx = params.length;
      where.push(`(
        ro.ro_number ILIKE $${idx}
        OR c.name ILIKE $${idx}
        OR CONCAT_WS(' ', v.year::text, v.make, v.model) ILIKE $${idx}
        OR ro.claim_number ILIKE $${idx}
        OR ro.insurance_claim_number ILIKE $${idx}
      )`);
    }

    if (normalizedStatus && normalizedStatus !== 'all') {
      if (normalizedStatus === 'open') {
        where.push(`${normalizedStatusExpr} NOT IN ('closed', 'completed', 'total_loss')`);
      } else if (normalizedStatus === 'in-progress') {
        where.push(`${normalizedStatusExpr} IN ('repair', 'paint', 'qc', 'in-progress')`);
      } else if (normalizedStatus === 'completed') {
        where.push(`${normalizedStatusExpr} IN ('closed', 'completed', 'total_loss')`);
      } else if (normalizedStatus === 'closed') {
        where.push(`${normalizedStatusExpr} IN ('closed', 'completed', 'total_loss')`);
      } else {
        params.push(normalizedStatus);
        where.push(`${normalizedStatusExpr} = $${params.length}`);
      }
    }

    if (assignedFilter && assignedFilter !== 'all') {
      params.push(assignedFilter);
      where.push(`ro.assigned_to = $${params.length}`);
    }

    if (normalizedJobType && normalizedJobType !== 'all') {
      params.push(normalizedJobType);
      where.push(`ro.job_type = $${params.length}`);
    }

    if (normalizedDateFrom) {
      params.push(normalizedDateFrom);
      where.push(`ro.created_at >= $${params.length}::date`);
    }

    if (normalizedDateTo) {
      params.push(normalizedDateTo);
      where.push(`ro.created_at < ($${params.length}::date + INTERVAL '1 day')`);
    }

    if (normalizedPaymentStatus && normalizedPaymentStatus !== 'all') {
      const paymentStatusExpr = `COALESCE(NULLIF(LOWER(ro.payment_status), ''), CASE WHEN COALESCE(ro.payment_received, 0) = 1 THEN 'succeeded' ELSE 'unpaid' END)`;
      if (['paid', 'succeeded'].includes(normalizedPaymentStatus)) {
        where.push(`${paymentStatusExpr} IN ('paid', 'succeeded')`);
      } else {
        params.push(normalizedPaymentStatus);
        where.push(`${paymentStatusExpr} = $${params.length}`);
      }
    }

    if (normalizedPaymentType && normalizedPaymentType !== 'all') {
      params.push(normalizedPaymentType);
      where.push(`ro.payment_type = $${params.length}`);
    }

    const ros = await dbAll(`
      SELECT ro.*, v.year, v.make, v.model, v.color, c.name as customer_name, c.phone as customer_phone
      FROM repair_orders ro
      LEFT JOIN vehicles v ON v.id = ro.vehicle_id
      LEFT JOIN customers c ON c.id = ro.customer_id
      WHERE ${where.join('\n        AND ')}
      ORDER BY ro.created_at DESC
    `, params);
    const payload = { ros: await redactROs(ros, req.user.shop_id) };
    await assertOrdinaryShop(req.user.shop_id);
    res.json(payload);
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/carryover-pending', auth, requireAdmin, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const ros = await dbAll(
      `
        SELECT
          ro.id,
          ro.ro_number,
          c.name AS customer_name,
          CONCAT_WS(' ', v.year::text, v.make, v.model) AS vehicle,
          ro.total AS total_cost,
          ro.billing_month,
          ro.status,
          ro.revenue_period,
          ro.carried_over
        FROM repair_orders ro
        LEFT JOIN customers c ON c.id = ro.customer_id
        LEFT JOIN vehicles v ON v.id = ro.vehicle_id
        WHERE ro.shop_id = $1
          AND ro.carried_over = TRUE
        ORDER BY ro.created_at ASC
      `,
      [req.user.shop_id]
    );
    await assertOrdinaryShop(req.user.shop_id);
    return res.json({ ros });
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    return res.status(500).json({ error: err.message });
  }
});

router.post('/from-schedule/:scheduleId', auth, requireTechnician, async (req, res) => {
  try {

    const schedule = await dbGet(
      `
        SELECT
          s.id,
          s.user_id,
          s.notes,
          s.shift_date,
          u.name AS scheduled_user_name,
          u.phone AS scheduled_user_phone
        FROM schedules s
        LEFT JOIN users u
          ON u.id = s.user_id
         AND u.shop_id = s.shop_id
        WHERE s.id = $1
          AND s.shop_id = $2
      `,
      [req.params.scheduleId, req.user.shop_id]
    );

    if (!schedule) {
      return res.status(404).json({ error: 'Schedule entry not found' });
    }

    const today = new Date().toISOString().split('T')[0];
    let roId;
    let roNumber;
    let attempts = 0;

    while (attempts < 5) {
      roNumber = await getNextRoNumber(req.user.shop_id, attempts);
      roId = uuidv4();

      try {
        await dbRun(
          `
            INSERT INTO repair_orders (
              id, shop_id, ro_number, status, intake_date, notes, assigned_to
            )
            VALUES ($1, $2, $3, 'intake', $4, $5, $6)
          `,
          [
            roId,
            req.user.shop_id,
            roNumber,
            today,
            schedule.notes || null,
            schedule.user_id || null,
          ]
        );
        break;
      } catch (err) {
        if (err?.code === '23505' || (err?.message && err.message.includes('duplicate key'))) {
          attempts += 1;
          continue;
        }
        throw err;
      }
    }

    if (attempts >= 5) {
      throw new Error('Failed to generate unique RO number after 5 attempts');
    }

    const scheduleSummary = [
      `Created from schedule ${schedule.shift_date || ''}`.trim(),
      schedule.scheduled_user_name ? `for ${schedule.scheduled_user_name}` : null,
      schedule.scheduled_user_phone ? `(${schedule.scheduled_user_phone})` : null,
    ].filter(Boolean).join(' ');

    await dbRun(
      'INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)',
      [uuidv4(), roId, null, 'intake', req.user.id, scheduleSummary || 'Created from schedule']
    );

    try {
      await createNotification(
        req.user.shop_id,
        null,
        'ro_created',
        'New Repair Order Created',
        `RO #${roNumber} created from schedule${schedule.scheduled_user_name ? ` for ${schedule.scheduled_user_name}` : ''}`,
        roId
      );
    } catch (notifyErr) {
      console.error(`[Notification] Failed to send schedule RO notification for RO ${roId}:`, notifyErr.message);
    }

    const created = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [roId, req.user.shop_id]);
    if (!created) return res.status(404).json({ error: 'Created RO not found' });

    return res.status(201).json(await enrichRO(created));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.put('/:id/revenue-period', auth, requireAdmin, async (req, res) => {
  try {
    const { revenue_period } = req.body || {};
    if (!['previous', 'current'].includes(revenue_period)) {
      return res.status(400).json({ error: 'Invalid revenue_period' });
    }

    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });

    if (revenue_period === 'current') {
      await dbRun(
        `
          UPDATE repair_orders
          SET revenue_period = $1,
              billing_month = TO_CHAR(NOW(), 'YYYY-MM'),
              carried_over = FALSE,
              updated_at = $2
          WHERE id = $3 AND shop_id = $4
        `,
        [revenue_period, new Date().toISOString(), req.params.id, req.user.shop_id]
      );
    } else {
      await dbRun(
        `
          UPDATE repair_orders
          SET revenue_period = $1,
              carried_over = FALSE,
              updated_at = $2
          WHERE id = $3 AND shop_id = $4
        `,
        [revenue_period, new Date().toISOString(), req.params.id, req.user.shop_id]
      );
    }

    const updated = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    return res.json({ ok: true, ro: await redactRO(updated, req.user.shop_id) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/job-cost/summary', auth, requireAdmin, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const { from, to } = req.query;
    let dateFilter = '';
    const params = [req.user.shop_id];
    if (from) { params.push(from); dateFilter += ` AND ro.created_at >= $${params.length}`; }
    if (to)   { params.push(to + ' 23:59:59'); dateFilter += ` AND ro.created_at <= $${params.length}`; }

    const rows = await dbAll(`
      SELECT ro.id, ro.ro_number, ro.status, ro.total, ro.parts_cost, ro.labor_cost,
             ro.sublet_cost, ro.true_profit, ro.created_at,
             c.name AS customer_name, v.year, v.make, v.model
      FROM repair_orders ro
      LEFT JOIN customers c ON c.id = ro.customer_id
      LEFT JOIN vehicles v ON v.id = ro.vehicle_id
      WHERE ro.shop_id = $1${dateFilter}
      ORDER BY ro.created_at DESC
    `, params);

    const selected = await selectedEconomics(req.user.shop_id, rows.map(row => row.id), req.user.role);
    const economics = summarizeEconomics(rows, selected, req.user.role);
    const totalJobs = rows.length;
    const totalRevenue = rows.reduce((sum, row) => sum + BigInt(dollarsToCents(row.total)), 0n);
    const revenueCents = Number(totalRevenue);
    if (!Number.isSafeInteger(revenueCents)) throw new Error('Revenue exceeds safe integer range');
    const grossProfit = economics.profit_cents === null ? null : economics.profit_cents / 100;
    const avgMargin = grossProfit === null ? null : revenueCents > 0
      ? Math.round(economics.profit_cents * 10000 / revenueCents) / 100 : 0;
    await assertOrdinaryShop(req.user.shop_id);
    res.json({ totalJobs, totalRevenue: revenueCents / 100,
      totalCost: economics.cost_cents === null ? null : economics.cost_cents / 100,
      grossProfit, avgMargin, profitableCount: economics.profitable_count,
      ...aggregateMetadata(economics), rows: rows.map(row => {
        const redacted = redactSelectedRO(row, selected);
        const panelEconomics = selected.get(String(row.id))?.panel_economics;
        return ['owner', 'admin'].includes(String(req.user.role || '').toLowerCase()) && panelEconomics
          ? { ...redacted, panel_economics: panelEconomics } : redacted;
      }) });
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ros/turnaround-estimate?job_type=collision&shop_id=...
router.get('/turnaround-estimate', auth, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const { job_type } = req.query;
    const shopId = req.user.shop_id;

    // Pull historical completion times: intake → closed, same job_type, last 90 days
    const history = await dbAll(`
      SELECT
        EXTRACT(EPOCH FROM (closed_log.created_at - intake_log.created_at)) / 86400 AS days
      FROM repair_orders ro
      JOIN job_status_log intake_log ON intake_log.ro_id = ro.id AND intake_log.to_status = 'intake'
      JOIN job_status_log closed_log ON closed_log.ro_id = ro.id AND closed_log.to_status = 'closed'
      WHERE ro.shop_id = $1
        AND ro.status = 'closed'
        AND ($2::text IS NULL OR ro.job_type = $2)
        AND closed_log.created_at > NOW() - INTERVAL '90 days'
      ORDER BY closed_log.created_at DESC
      LIMIT 50
    `, [shopId, job_type || null]);

    // Active RO count (workload factor)
    const activeRow = await dbGet(
      `SELECT COUNT(*) as cnt FROM repair_orders WHERE shop_id = $1 AND COALESCE(NULLIF(LOWER(TRIM(status)), ''), 'intake') NOT IN ('closed', 'completed', 'total_loss')`,
      [shopId]
    );
    const activeCount = parseInt(activeRow?.cnt || 0);

    let minDays;
    let maxDays;

    if (history.length >= 3) {
      // Sort completion times ascending
      const days = history.map(r => parseFloat(r.days)).sort((a, b) => a - b);
      const p25 = days[Math.floor(days.length * 0.25)];
      const p75 = days[Math.floor(days.length * 0.75)];
      // Add workload buffer: +0.25 days per active RO over 5
      const buffer = Math.max(0, (activeCount - 5) * 0.25);
      minDays = Math.max(1, Math.round(p25 + buffer));
      maxDays = Math.max(minDays + 1, Math.round(p75 + buffer));
    } else {
      // Fallback defaults by job_type
      const defaults = {
        collision: [5, 10],
        mechanical: [1, 3],
        pdr: [1, 2],
        detailing: [1, 1],
        glass: [1, 2],
      };
      [minDays, maxDays] = defaults[job_type] || [3, 7];
    }

    // Convert to calendar dates (skip weekends)
    function addBusinessDays(date, days) {
      let d = new Date(date);
      let added = 0;
      while (added < days) {
        d.setDate(d.getDate() + 1);
        const dow = d.getDay();
        if (dow !== 0 && dow !== 6) added++;
      }
      return d;
    }

    const now = new Date();
    const startDate = addBusinessDays(now, minDays);
    const endDate = addBusinessDays(now, maxDays);

    const fmt = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const isoDate = (d) => d.toISOString().split('T')[0];

    await assertOrdinaryShop(req.user.shop_id);
    res.json({
      minDays,
      maxDays,
      startDate: isoDate(startDate),
      endDate: isoDate(endDate),
      label: startDate.toDateString() === endDate.toDateString()
        ? fmt(startDate)
        : `${fmt(startDate)} – ${fmt(endDate)}`,
      basedOnSamples: history.length,
      activeROs: activeCount,
    });
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    console.error('[Turnaround]', err.message);
    res.status(500).json({ error: err.message });
  }
});

async function bulkStatusUpdateHandler(req, res) {
  try {
    const { ids, status, new_status } = req.body || {};
    const normalizedStatus = String(new_status || status || '').trim().toLowerCase();
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });
    if (!STATUSES.includes(normalizedStatus)) return res.status(400).json({ error: 'Invalid status' });

    await dbRun(
      `UPDATE repair_orders
       SET status = $1, updated_at = NOW()
       WHERE shop_id::text = $2::text
         AND id::text = ANY($3::text[])`,
      [normalizedStatus, req.user.shop_id, ids]
    );
    res.json({ updated: ids.length });
  } catch (err) {
    console.error('[RO Bulk Status] failed:', err);
    res.status(500).json({ error: 'Bulk status update failed' });
  }
}

// POST /api/repair-orders/bulk-status
router.post('/bulk-status', auth, requireTechnician, bulkStatusUpdateHandler);

// POST /api/ros/bulk-update — backward compatible bulk status endpoint
router.post('/bulk-update', auth, requireTechnician, bulkStatusUpdateHandler);

router.get('/:id/supplement-audit', auth, async (req, res) => {
  try {
    const ro = await dbGet(
      'SELECT id FROM repair_orders WHERE id = $1 AND shop_id = $2',
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const lineItems = await dbAll(
      `SELECT id, type, description, quantity, unit_price
       FROM estimate_line_items
       WHERE ro_id = $1 AND shop_id = $2
       ORDER BY sort_order ASC, created_at ASC`,
      [req.params.id, req.user.shop_id]
    );

    const flags = runSupplementAudit(lineItems);
    return res.json({
      roId: req.params.id,
      flags,
      summary: summarizeAudit(flags),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });
    const payload = await enrichRO(ro);
    const actorRole = String(req.user.role || '').toLowerCase();

    if (payload.panel_estimator_selected) {
      const selected = await selectedEconomics(req.user.shop_id, [ro.id], actorRole);
      const economics = selected.get(String(ro.id))?.panel_economics;
      if (economics) payload.panel_economics = economics;
    } else if (['owner', 'admin'].includes(actorRole)) {
      try {
        const [costProfile, laborHoursRow] = await Promise.all([
          dbGet(
            `SELECT parts_margin_pct, materials_margin_pct, sublet_margin_pct,
                    blended_labor_cost_per_hr, labor_rate
             FROM shops
             WHERE id = $1`,
            [req.user.shop_id]
          ),
          dbGet(
            `SELECT SUM(quantity) AS labor_hours
             FROM estimate_line_items
             WHERE ro_id = $1 AND shop_id = $2 AND type = 'labor'`,
            [req.params.id, req.user.shop_id]
          ),
        ]);
        const opts = { laborRate: costProfile?.labor_rate };
        if (laborHoursRow?.labor_hours != null) {
          opts.laborHours = Number(laborHoursRow.labor_hours);
        }
        const profitBreakdown = await calculatePersistedTrueProfit(ro, costProfile, opts);
        payload.profit_breakdown = profitBreakdown.costProfileApplied === false
          ? { ...profitBreakdown, costProfileApplied: false }
          : profitBreakdown;
      } catch (profitError) {
        if (require('../services/shopPolicy').isShopPolicyError(profitError)) throw profitError;
        console.error('[RO Profit Breakdown] failed:', profitError);
      }
    }

    await assertOrdinaryShop(req.user.shop_id);
    res.json(payload);
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id/invoice', auth, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });
    const shop = await dbGet('SELECT * FROM shops WHERE id = $1', [ro.shop_id]);
    const deliveryFeeBreakdown = await calculateDeliveryFeeBreakdown(ro);
    const baseTotal = Number(
      ro.total
      || (Number(ro.parts_cost || 0) + Number(ro.labor_cost || 0) + Number(ro.sublet_cost || 0) + Number(ro.tax || 0))
    );
    const invoiceTotalWithDelivery = toMoney(baseTotal + Number(deliveryFeeBreakdown.total_fee || 0));
    const enriched = await enrichRO(ro);
    await require('../services/shopPolicy').assertExternalEffectsAllowed(ro.shop_id);
    res.json({
      ...enriched,
      shop,
      delivery_fee_breakdown: deliveryFeeBreakdown,
      invoice_total_with_delivery: invoiceTotalWithDelivery,
    });
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/email-invoice', auth, requireTechnician, async (req, res) => {
  try {
    await assertOrdinaryShop(req.user.shop_id);
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const customer = await dbGet('SELECT name, email FROM customers WHERE id = $1 AND shop_id = $2', [ro.customer_id, ro.shop_id]);
    if (!customer?.email) return res.status(400).json({ error: 'Customer email not found' });

    const shop = await dbGet('SELECT name, phone FROM shops WHERE id = $1', [ro.shop_id]);
    await require('../services/shopPolicy').assertExternalEffectsAllowed(ro.shop_id);
    const invoiceTotal = Number(ro.total || (Number(ro.parts_cost || 0) + Number(ro.labor_cost || 0) + Number(ro.sublet_cost || 0)));
    const subject = `Invoice ${ro.ro_number} from ${shop?.name || 'REVV Shop'}`;
    const html = `
      <h3>Invoice Ready</h3>
      <p>RO: <strong>${ro.ro_number}</strong></p>
      <p>Total: <strong>$${invoiceTotal.toFixed(2)}</strong></p>
      <p>Thank you for your business.${shop?.phone ? ` Contact us: ${shop.phone}` : ''}</p>
    `;

    await require('../services/shopPolicy').assertExternalEffectsAllowed(ro.shop_id);
    const sent = await sendMail(customer.email, subject, html, ro.shop_id);
    if (!sent) {
      console.log('[InvoiceEmail] Email skipped: mail not configured', { roId: ro.id, customer: customer.email });
      return res.json({ ok: true, skipped: true, reason: 'email_not_configured' });
    }
    await assertOrdinaryShop(ro.shop_id);
    return res.json({ ok: true });
  } catch (err) {
    if (require('../services/shopPolicy').isShopPolicyError(err)) return excludedPolicy(res, err);
    return res.status(500).json({ error: err.message });
  }
});

router.get('/:id/notes', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await dbGet(
      'SELECT id FROM repair_orders WHERE id = $1 AND shop_id = $2',
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const notes = await dbAll(
      `SELECT
         n.id,
         n.ro_id,
         n.user_id,
         n.note,
         n.created_at,
         COALESCE(u.name, 'Unknown') AS author_name
       FROM ro_internal_notes n
       LEFT JOIN users u ON u.id = n.user_id
       WHERE n.ro_id = $1 AND n.shop_id = $2
       ORDER BY n.created_at DESC`,
      [req.params.id, req.user.shop_id]
    );
    return res.json({ notes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/:id/notes', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await dbGet(
      'SELECT id FROM repair_orders WHERE id = $1 AND shop_id = $2',
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const note = String(req.body?.note || '').trim();
    if (!note) return res.status(400).json({ error: 'Note is required' });

    const id = uuidv4();
    await dbRun(
      `INSERT INTO ro_internal_notes (id, ro_id, shop_id, user_id, note)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, req.params.id, req.user.shop_id, req.user.id, note]
    );

    const created = await dbGet(
      `SELECT
         n.id,
         n.ro_id,
         n.user_id,
         n.note,
         n.created_at,
         COALESCE(u.name, 'Unknown') AS author_name
       FROM ro_internal_notes n
       LEFT JOIN users u ON u.id = n.user_id
       WHERE n.id = $1`,
      [id]
    );
    return res.status(201).json({ note: created });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.delete('/:id/notes/:noteId', auth, requireAdmin, async (req, res) => {
  try {
    const ro = await dbGet(
      'SELECT id FROM repair_orders WHERE id = $1 AND shop_id = $2',
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const note = await dbGet(
      'SELECT id FROM ro_internal_notes WHERE id = $1 AND ro_id = $2 AND shop_id = $3',
      [req.params.noteId, req.params.id, req.user.shop_id]
    );
    if (!note) return res.status(404).json({ error: 'Note not found' });

    await dbRun('DELETE FROM ro_internal_notes WHERE id = $1 AND shop_id = $2', [req.params.noteId, req.user.shop_id]);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/:id/insurance', auth, async (req, res) => {
  try {
    const ro = await dbGet(
      `SELECT
        id, shop_id,
        insurance_claim_number, insurance_company,
        adjuster_name, adjuster_phone, adjuster_email,
        policy_number, deductible, is_drp,
        insurance_approved_amount, supplement_status,
        supplement_amount, supplement_notes, total_insurer_owed,
        claim_number, insurer
      FROM repair_orders
      WHERE id = $1 AND shop_id = $2`,
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    return res.json({
      insurance_claim_number: ro.insurance_claim_number || ro.claim_number || null,
      insurance_company: ro.insurance_company || ro.insurer || null,
      adjuster_name: ro.adjuster_name || null,
      adjuster_phone: ro.adjuster_phone || null,
      adjuster_email: ro.adjuster_email || null,
      policy_number: ro.policy_number || null,
      deductible: ro.deductible !== null && ro.deductible !== undefined ? Number(ro.deductible) : null,
      is_drp: !!ro.is_drp,
      insurance_approved_amount: ro.insurance_approved_amount !== null && ro.insurance_approved_amount !== undefined ? Number(ro.insurance_approved_amount) : null,
      supplement_status: normalizeSupplementStatus(ro.supplement_status) || 'none',
      supplement_amount: ro.supplement_amount !== null && ro.supplement_amount !== undefined ? Number(ro.supplement_amount) : null,
      supplement_notes: ro.supplement_notes || null,
      total_insurer_owed: ro.total_insurer_owed !== null && ro.total_insurer_owed !== undefined
        ? Number(ro.total_insurer_owed)
        : ((Number(ro.insurance_approved_amount) || 0) + (Number(ro.supplement_amount) || 0)),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.patch('/:id/insurance', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await dbGet('SELECT id FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const allowed = [
      'insurance_claim_number',
      'insurance_company',
      'adjuster_name',
      'adjuster_phone',
      'adjuster_email',
      'policy_number',
      'deductible',
      'is_drp',
      'insurance_approved_amount',
      'supplement_status',
      'supplement_amount',
      'supplement_notes',
      'total_insurer_owed',
    ];
    const updates = {};
    for (const field of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) updates[field] = req.body[field];
    }
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No insurance fields provided' });

    if (Object.prototype.hasOwnProperty.call(updates, 'supplement_status')) {
      const normalized = normalizeSupplementStatus(updates.supplement_status);
      if (!normalized) return res.status(400).json({ error: 'Invalid supplement_status' });
      updates.supplement_status = normalized;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'is_drp')) {
      updates.is_drp = !!updates.is_drp;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'insurance_approved_amount')) {
      updates.insurance_approved_amount = roundToIntCents(updates.insurance_approved_amount);
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'supplement_amount')) {
      updates.supplement_amount = roundToIntCents(updates.supplement_amount);
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'deductible')) {
      updates.deductible = normalizeMoney(updates.deductible, 0);
    }

    if (!Object.prototype.hasOwnProperty.call(updates, 'total_insurer_owed')) {
      const existing = await dbGet(
        'SELECT insurance_approved_amount, supplement_amount FROM repair_orders WHERE id = $1 AND shop_id = $2',
        [req.params.id, req.user.shop_id]
      );
      const approved = Object.prototype.hasOwnProperty.call(updates, 'insurance_approved_amount')
        ? (updates.insurance_approved_amount || 0)
        : (Number(existing?.insurance_approved_amount) || 0);
      const supplement = Object.prototype.hasOwnProperty.call(updates, 'supplement_amount')
        ? (updates.supplement_amount || 0)
        : (Number(existing?.supplement_amount) || 0);
      updates.total_insurer_owed = approved + supplement;
    } else {
      updates.total_insurer_owed = roundToIntCents(updates.total_insurer_owed);
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'insurance_claim_number')) {
      updates.claim_number = updates.insurance_claim_number || null;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'insurance_company')) {
      updates.insurer = updates.insurance_company || null;
    }

    updates.updated_at = new Date().toISOString();
    const keys = Object.keys(updates);
    const vals = Object.values(updates);
    const setClauses = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
    await dbRun(`UPDATE repair_orders SET ${setClauses} WHERE id = $${keys.length + 1} AND shop_id = $${keys.length + 2}`, [...vals, req.params.id, req.user.shop_id]);

    const refreshed = await dbGet(
      `SELECT
        insurance_claim_number, insurance_company,
        adjuster_name, adjuster_phone, adjuster_email,
        policy_number, deductible, is_drp,
        insurance_approved_amount, supplement_status,
        supplement_amount, supplement_notes, total_insurer_owed
      FROM repair_orders
      WHERE id = $1 AND shop_id = $2`,
      [req.params.id, req.user.shop_id]
    );
    return res.json(refreshed);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/:id/supplement', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await dbGet(
      'SELECT id, shop_id, ro_number, insurance_approved_amount FROM repair_orders WHERE id::text = $1::text AND shop_id::text = $2::text',
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const amount = roundToIntCents(req.body?.amount);
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() : '';
    if (amount === null || amount <= 0) return res.status(400).json({ error: 'Enter a supplement amount greater than $0.00.' });

    const now = new Date().toISOString();
    const duplicate = await dbGet(
      `SELECT id
       FROM ro_supplements
       WHERE ro_id::text = $1::text
         AND shop_id::text = $2::text
         AND COALESCE(amount_cents, ROUND(COALESCE(amount, 0) * 100)::int, 0) = $3
         AND COALESCE(notes, '') = $4
         AND LOWER(COALESCE(status, '')) IN ('requested', 'pending', 'approved')
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [req.params.id, req.user.shop_id, amount, notes]
    );

    let supplementId = duplicate?.id || null;
    if (!duplicate) {
      supplementId = uuidv4();
      await dbRun(
        `INSERT INTO ro_supplements (
           id, ro_id, shop_id, description, amount, amount_cents, status, submitted_date, notes, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_DATE, $8, $9, $9)`,
        [
          supplementId,
          req.params.id,
          req.user.shop_id,
          notes || 'Supplement request',
          (amount / 100).toFixed(2),
          amount,
          'requested',
          notes || null,
          now,
        ]
      );
    }

    const updated = await recomputeSupplementLedgerTotals(req.params.id, req.user.shop_id);

    await ensureRoCommsTable();
    if (!duplicate) {
      await dbRun(
        `INSERT INTO ro_comms (id, ro_id, shop_id, user_id, channel, direction, summary)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          uuidv4(),
          req.params.id,
          req.user.shop_id,
          req.user.id,
          'in-person',
          'outbound',
          `Supplement requested: $${(amount / 100).toFixed(2)}${notes ? ` — ${notes}` : ''}`,
        ]
      );

      await createNotification(
        req.user.shop_id,
        null,
        'supplement_requested',
        'Supplement Requested',
        `RO #${ro.ro_number || 'N/A'} supplement requested for $${(amount / 100).toFixed(2)}`,
        req.params.id
      ).catch(() => {});
    }

    return res.json({ ...updated, supplement_id: supplementId, duplicate: Boolean(duplicate) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.patch('/:id/supplement/:supplementId', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await dbGet(
      'SELECT id FROM repair_orders WHERE id::text = $1::text AND shop_id::text = $2::text',
      [req.params.id, req.user.shop_id]
    );
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const status = normalizeSupplementStatus(req.body?.status);
    if (!status || status === 'none') {
      return res.status(400).json({ error: 'Invalid supplement status' });
    }

    const supplement = await dbGet(
      `SELECT id
       FROM ro_supplements
       WHERE id::text = $1::text
         AND ro_id::text = $2::text
         AND shop_id::text = $3::text`,
      [req.params.supplementId, req.params.id, req.user.shop_id]
    );
    if (!supplement) return res.status(404).json({ error: 'Supplement not found' });

    await dbRun(
      `UPDATE ro_supplements
       SET status = $1, updated_at = $2
       WHERE id::text = $3::text
         AND ro_id::text = $4::text
         AND shop_id::text = $5::text`,
      [status, new Date().toISOString(), req.params.supplementId, req.params.id, req.user.shop_id]
    );

    const updated = await recomputeSupplementLedgerTotals(req.params.id, req.user.shop_id);
    return res.json({ ...updated, supplement_id: req.params.supplementId });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/:id/approval-link', auth, requireTechnician, async (req, res) => {
  try {
    await ensureApprovalLinksTable();
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const token = uuidv4().replace(/-/g, '');
    const existing = await dbGet(
      'SELECT id FROM estimate_approval_links WHERE ro_id = $1 AND shop_id = $2 AND responded_at IS NULL',
      [ro.id, req.user.shop_id]
    );
    if (existing) {
      await dbRun('DELETE FROM estimate_approval_links WHERE id = $1 AND shop_id = $2', [existing.id, req.user.shop_id]);
    }
    await dbRun(
      `INSERT INTO estimate_approval_links (id, ro_id, shop_id, token, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [uuidv4(), ro.id, req.user.shop_id, token, req.user.id]
    );
    await dbRun('UPDATE repair_orders SET estimate_token = $1, updated_at = $2 WHERE id = $3 AND shop_id = $4', [token, new Date().toISOString(), ro.id, req.user.shop_id]);
    return res.json({ token, link: `${req.protocol}://${req.get('host')}/approve/${token}` });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.use('/approval', publicRequestError(publicTokenLimiter));

router.get('/approval/:token/pdf', approvalNoStore, publicTokenLimiter,
  panelPublicHandler(pool, 'pdf'), (req, res) => res.status(404).json({ error: 'NOT_FOUND' }));

router.get('/approval/:token', approvalNoStore, publicTokenLimiter, panelPublicHandler(pool, 'get'), async (req, res) => {
  try {
    await ensureApprovalLinksTable();
    const link = await dbGet('SELECT * FROM estimate_approval_links WHERE token = $1', [req.params.token]);
    if (!link) return res.status(404).json({ error: 'Link not found' });

    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1', [link.ro_id]);
    if (!ro) return res.status(404).json({ error: 'Repair order not found' });
    const deliveryFeeBreakdown = await calculateDeliveryFeeBreakdown(ro);
    const estimateTotalWithDelivery = toMoney(Number(ro.total || 0) + Number(deliveryFeeBreakdown.total_fee || 0));
    const customer = await dbGet('SELECT id, name, phone, email FROM customers WHERE id = $1', [ro.customer_id]);
    const vehicle = await dbGet('SELECT id, year, make, model FROM vehicles WHERE id = $1', [ro.vehicle_id]);
    const shop = await dbGet('SELECT id, name, phone FROM shops WHERE id = $1', [ro.shop_id]);

    return res.json({
      link: { token: link.token, responded_at: link.responded_at, decline_reason: link.decline_reason },
      ro: {
        id: ro.id,
        ro_number: ro.ro_number,
        status: ro.status,
        parts_cost: ro.parts_cost || 0,
        labor_cost: ro.labor_cost || 0,
        sublet_cost: ro.sublet_cost || 0,
        tax: ro.tax || 0,
        total: ro.total || 0,
        delivery_fee_breakdown: deliveryFeeBreakdown,
        total_with_delivery: estimateTotalWithDelivery,
      },
      customer,
      vehicle,
      shop,
    });
  } catch (err) {
    return approvalError(res, err);
  }
});

router.post(['/approval/:token', '/approval/:token/respond'], approvalNoStore, publicTokenLimiter,
  panelPublicHandler(pool, 'respond'), async (req, res) => {
  try {
    const { ro, decision } = await respondLegacyApproval(pool, req.params.token, req.body, 'status');
    if (decision === 'approve') queueStatusSMS(ro.id, ro.shop_id, 'approval');
    return res.json({ ok: true, decision });
  } catch (err) { return approvalError(res, err); }
});

router.use('/approval', publicRequestError(publicTokenLimiter));

router.post('/', auth, requireTechnician, roLimitGuard, async (req, res) => {
  try {
    const consent = consentMutation(req.body, req.user.id);
    const { customer_id, vehicle_id, job_type, payment_type, claim_number, policy_number, insurer, adjuster_name, adjuster_phone, adjuster_email, deductible, notes, estimated_delivery, damaged_panels, email_consent, preferred_contact_method } = req.body;
    if (!customer_id || !vehicle_id) {
      return res.status(400).json({ error: 'customer_id and vehicle_id are required' });
    }
    const customer = await dbGet('SELECT id, email FROM customers WHERE id = $1 AND shop_id = $2', [customer_id, req.user.shop_id]);
    if (!customer) return res.status(400).json({ error: 'Invalid customer_id for this shop' });
    if (email_consent === true && !customer.email) {
      return res.status(400).json({ error: 'Customer email is required for email status updates.' });
    }
    const vehicle = await dbGet(
      'SELECT id, year, make, model, vin FROM vehicles WHERE id = $1 AND shop_id = $2 AND customer_id = $3',
      [vehicle_id, req.user.shop_id, customer_id]
    );
    if (!vehicle) return res.status(400).json({ error: 'Invalid vehicle_id for this customer/shop' });
    if (consent) {
      await dbRun(
        `UPDATE customers SET sms_consent = $1, sms_consent_at = $2,
           sms_consent_method = $3, sms_consent_by = $4 WHERE id = $5 AND shop_id = $6`,
        [consent.sms_consent, consent.sms_consent_at, consent.sms_consent_method,
          consent.sms_consent_by, customer_id, req.user.shop_id]
      );
    }
    if (typeof email_consent === 'boolean' || preferred_contact_method) {
      await dbRun(
        `UPDATE customers SET
           email_consent = COALESCE($1, email_consent),
           preferred_contact_method = COALESCE($2, preferred_contact_method)
         WHERE id = $3 AND shop_id = $4`,
        [
          typeof email_consent === 'boolean' ? email_consent : null,
          preferred_contact_method || null,
          customer_id,
          req.user.shop_id,
        ]
      );
    }

    const duplicateConditions = ['ro.customer_id = $2'];
    const duplicateParams = [req.user.shop_id, customer_id];
    if (vehicle?.year && vehicle?.make && vehicle?.model) {
      duplicateParams.push(vehicle.year, vehicle.make, vehicle.model);
      let vehicleCondition = `
        v.year = $3
        AND LOWER(COALESCE(v.make, '')) = LOWER($4)
        AND LOWER(COALESCE(v.model, '')) = LOWER($5)
      `;
      if (vehicle.vin) {
        duplicateParams.push(vehicle.vin);
        vehicleCondition += ` AND LOWER(COALESCE(v.vin, '')) = LOWER($6)`;
      }
      duplicateConditions.push(`(${vehicleCondition})`);
    }
    const duplicateRows = await dbAll(
      `
        SELECT ro.id, ro.ro_number, ro.status, ro.created_at
        FROM repair_orders ro
        LEFT JOIN vehicles v ON v.id = ro.vehicle_id
        WHERE ro.shop_id = $1
          AND COALESCE(NULLIF(LOWER(TRIM(ro.status)), ''), 'intake') NOT IN ('closed', 'completed', 'total_loss')
          AND ro.created_at >= NOW() - INTERVAL '30 days'
          AND (${duplicateConditions.join(' OR ')})
        ORDER BY ro.created_at DESC
      `,
      duplicateParams
    );

    let roNumber;
    let roId;
    let attempts = 0;
    const today = new Date().toISOString().split('T')[0];
    const panelsJson = Array.isArray(damaged_panels) ? JSON.stringify(damaged_panels) : (damaged_panels || '[]');
    while (attempts < 5) {
      roNumber = await getNextRoNumber(req.user.shop_id, attempts);
      roId = uuidv4();
      try {
        await dbRun(`
          INSERT INTO repair_orders (
            id, shop_id, ro_number, vehicle_id, customer_id, job_type, status, payment_type,
            claim_number, insurer, insurance_claim_number, insurance_company,
            policy_number, adjuster_name, adjuster_phone, adjuster_email, deductible, intake_date, estimated_delivery, notes, damaged_panels
          )
          VALUES ($1, $2, $3, $4, $5, $6, 'intake', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
        `, [
          roId,
          req.user.shop_id,
          roNumber,
          vehicle_id,
          customer_id,
          job_type || 'collision',
          payment_type || 'insurance',
          claim_number || null,
          insurer || null,
          claim_number || null,
          insurer || null,
          policy_number || null,
          adjuster_name || null,
          adjuster_phone || null,
          adjuster_email || null,
          deductible || 0,
          today,
          estimated_delivery || null,
          notes || null,
          panelsJson
        ]);
        break;
      } catch (err) {
        if (err?.code === '23505' || (err?.message && err.message.includes('duplicate key'))) {
          attempts += 1;
          continue;
        }
        throw err;
      }
    }
    if (attempts >= 5) throw new Error('Failed to generate unique RO number after 5 attempts');
    await dbRun('INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by) VALUES ($1, $2, $3, $4, $5)', [uuidv4(), roId, null, 'intake', req.user.id]);
    await createNotification(
      req.user.shop_id,
      null,
      'ro_created',
      'New Repair Order Created',
      `RO #${roNumber} — ${job_type || 'collision'} job has been opened`,
      roId
    );
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1', [roId]);
    
    // Auto-generate tracking link and send SMS (non-blocking)
    setImmediate(async () => {
      try {
        // Get customer and shop info
        const roContext = await dbGet(`
          SELECT ro.*, c.phone as customer_phone, c.name as customer_name,
                 c.sms_consent, c.sms_consent_at, c.sms_consent_method, c.sms_consent_by,
                 s.name as shop_name, s.twilio_phone_number
          FROM repair_orders ro
          LEFT JOIN customers c ON c.id = ro.customer_id AND c.shop_id = ro.shop_id
          LEFT JOIN shops s ON s.id = ro.shop_id
          WHERE ro.id = $1 AND ro.shop_id = $2
        `, [roId, req.user.shop_id]);
        
        if (!roContext?.customer_phone || !hasConfirmedSmsConsent(roContext)) {
          console.log('[Auto-Track] SMS skipped: missing phone or confirmed consent');
          return;
        }
        
        const token = await ensureTrackingToken(roId, req.user.shop_id);
        
        // Send SMS
        if (await isConfiguredForShop(req.user.shop_id)) {
          const baseUrl = process.env.APP_URL || process.env.PUBLIC_URL || 'https://revvshop.app';
          const trackingUrl = `${baseUrl}/track/${token}`;
          const message = `Hi ${roContext.customer_name || 'there'}! Track your vehicle repair at ${roContext.shop_name}:\n${trackingUrl}`;
          const result = await sendSMS(roContext.customer_phone, message, { shopId: req.user.shop_id });
          console.log(result.ok ? '[Auto-Track] SMS sent' : '[Auto-Track] SMS not sent');
        }
      } catch (err) {
        console.error('[Auto-Track] Tracking SMS failed');
      }
    });

    const enriched = await enrichRO(ro);
    recordOwnerActivity({
      shopId: req.user.shop_id,
      roId,
      actor: req.user,
      eventType: 'ro_created',
      severity: 'important',
      summary: `${req.user.name || req.user.email || 'A team member'} opened ${roNumber}`,
      after: { status: 'intake', job_type: job_type || 'collision', payment_type: payment_type || 'insurance' },
    });
    if (duplicateRows.length > 0) {
      return res.status(201).json({
        ...enriched,
        duplicate_warning: {
          count: duplicateRows.length,
          ros: duplicateRows.map((dup) => ({
            id: dup.id,
            ro_number: dup.ro_number,
            status: dup.status,
            created_at: dup.created_at,
          })),
        },
      });
    }
    res.status(201).json(enriched);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

async function importEstimateHandler(req, res) {
  let client;
  let committed = false;
  try {
    const body = req.body || {};
    const vehicle = body.vehicle || {};
    const customer = body.customer || {};
    const insurance = body.insurance || {};
    const lineItems = normalizeImportedEstimateItems(body.line_items);

    const customerName = cleanText(customer.name || body.customer_name, 160) || 'Imported Estimate Customer';
    const customerPhone = cleanText(customer.phone || body.customer_phone, 50);
    // Only the explicit top-level staff attestation can consent; OCR/nested evidence is ignored.
    const consent = consentMutation(body, req.user.id);
    const customerSmsConsent = consent?.sms_consent === true;
    const vehicleYear = cleanYear(vehicle.year || body.vehicle_year);
    const vehicleMake = cleanText(vehicle.make || body.vehicle_make, 80);
    const vehicleModel = cleanText(vehicle.model || body.vehicle_model, 120);

    if (!vehicleMake || !vehicleModel) {
      return res.status(400).json({ error: 'Vehicle make and model are required' });
    }
    if (Array.isArray(body.line_items) && body.line_items.length > 300) {
      return res.status(400).json({ error: 'Too many line items' });
    }

    const shop = await dbGet('SELECT id FROM shops WHERE id = $1', [req.user.shop_id]);
    if (!shop) return res.status(401).json({ error: 'Session expired. Please log out and back in.' });

    const customerId = uuidv4();
    const vehicleId = uuidv4();
    const today = new Date().toISOString().split('T')[0];
    const claimNumber = cleanText(insurance.claim_number || body.claim_number, 120);
    const insuranceCompany = cleanText(insurance.company || body.insurance_company, 160);
    const deductible = normalizeMoney(insurance.deductible || body.deductible, 0);
    client = await pool.connect();
    const txGet = async (sql, params = []) => {
      const result = await client.query(sql, params);
      return result.rows[0] || null;
    };
    const txRun = (sql, params = []) => client.query(sql, params);

    await client.query('BEGIN');

    await txRun(
      `INSERT INTO customers (id, shop_id, name, phone, sms_consent, email, address, insurance_company, policy_number, sms_consent_at, sms_consent_method, sms_consent_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        customerId,
        req.user.shop_id,
        customerName,
        customerPhone,
        customerSmsConsent,
        cleanText(customer.email || body.customer_email, 160),
        cleanText(customer.address || body.customer_address, 255),
        insuranceCompany,
        cleanText(insurance.policy_number || body.policy_number, 120),
        consent?.sms_consent_at || null, consent?.sms_consent_method || null, consent?.sms_consent_by || null,
      ]
    );

    await txRun(
      `INSERT INTO vehicles (id, shop_id, customer_id, year, make, model, vin, color, plate, mileage)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        vehicleId,
        req.user.shop_id,
        customerId,
        vehicleYear,
        vehicleMake,
        vehicleModel,
        cleanText(vehicle.vin || body.vin, 40),
        cleanText(vehicle.color, 80),
        cleanText(vehicle.plate, 40),
        null,
      ]
    );

    let roNumber;
    let roId;
    let attempts = 0;
    while (attempts < 5) {
      roNumber = await getNextRoNumber(req.user.shop_id, attempts);
      roId = uuidv4();
      await txRun('SAVEPOINT import_estimate_ro_insert');
      try {
        await txRun(
          `INSERT INTO repair_orders (
             id, shop_id, ro_number, vehicle_id, customer_id, job_type, status, payment_type,
             claim_number, insurer, insurance_claim_number, insurance_company,
             adjuster_name, adjuster_phone, adjuster_email, deductible, intake_date, notes
           )
           VALUES ($1, $2, $3, $4, $5, 'collision', 'intake', 'insurance',
                   $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            roId,
            req.user.shop_id,
            roNumber,
            vehicleId,
            customerId,
            claimNumber,
            insuranceCompany,
            claimNumber,
            insuranceCompany,
            cleanText(insurance.adjuster_name || body.adjuster_name, 160),
            cleanText(insurance.adjuster_phone || body.adjuster_phone, 50),
            cleanText(insurance.adjuster_email || body.adjuster_email, 160),
            deductible,
            today,
            cleanText(body.notes, 1000) || 'Created from CCC/Mitchell estimate import',
          ]
        );
        await txRun('RELEASE SAVEPOINT import_estimate_ro_insert');
        break;
      } catch (err) {
        await txRun('ROLLBACK TO SAVEPOINT import_estimate_ro_insert');
        await txRun('RELEASE SAVEPOINT import_estimate_ro_insert');
        if (err?.code === '23505' || (err?.message && err.message.includes('duplicate key'))) {
          attempts += 1;
          continue;
        }
        throw err;
      }
    }
    if (attempts >= 5) throw new Error('Failed to generate unique RO number after 5 attempts');

    for (let i = 0; i < lineItems.length; i += 1) {
      const item = lineItems[i];
      await txRun(
        `INSERT INTO estimate_line_items (id, ro_id, shop_id, type, description, quantity, unit_price, taxable, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [uuidv4(), roId, req.user.shop_id, item.type, item.description, item.quantity, item.unit_price, item.type === 'parts', i]
      );

      if (item.type === 'parts') {
        await txRun(
          `INSERT INTO parts_requests (id, ro_id, requested_by, part_name, part_number, quantity, status, notes)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
          [
            uuidv4(),
            roId,
            req.user.id,
            item.description,
            item.part_number,
            Math.max(1, Math.ceil(item.quantity || 1)),
            importedItemNotes(item),
          ]
        );
      }

      if (item.type === 'labor' || item.type === 'sublet') {
        const estimatedHours = item.labor_units ?? (item.type === 'labor' ? item.quantity : null);
        await txRun(
          `INSERT INTO ro_operations (id, ro_id, shop_id, title, operation_type, technician_id,
             status, estimated_hours, labor_rate, notes, sort_order, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10, NOW(), NOW())`,
          [
            uuidv4(),
            roId,
            req.user.shop_id,
            item.description,
            operationTypeForImportedItem(item),
            null,
            estimatedHours,
            item.type === 'labor' ? item.unit_price : null,
            importedItemNotes(item),
            i,
          ]
        );
      }
    }

    // The new RO is not visible outside this transaction until COMMIT. Policy
    // and resource checks must use the same server-owned client as its writes.
    const summary = await syncImportedRoFinancials(roId, req.user.shop_id, txGet, txRun,
      async (sql, params) => (await client.query(sql, params)).rows);
    await txRun(
      'INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)',
      [uuidv4(), roId, null, 'intake', req.user.id, `Created from estimate import (${lineItems.length} line items)`]
    );
    const ro = await txGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [roId, req.user.shop_id]);
    await client.query('COMMIT');
    committed = true;
    await sendCustomerOptInConfirmation({
      phone: customerPhone,
      smsConsent: customerSmsConsent,
      shopId: req.user.shop_id,
    });
    createNotification(
      req.user.shop_id,
      null,
      'ro_created',
      'New Repair Order Created',
      `RO #${roNumber} created from estimate import`,
      roId
    ).catch(() => {});

    return res.status(201).json({
      success: true,
      ro: await enrichRO(ro),
      imported_line_count: lineItems.length,
      summary,
    });
  } catch (err) {
    if (client && !committed) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        console.error('[RO Import Estimate] Rollback error:', rollbackErr?.message || rollbackErr);
      }
    }
    if (err.status === 400 || err.status === 401) return res.status(err.status).json({ error: err.message });
    console.error('[RO Import Estimate] Error:', err?.message || err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    if (client) client.release();
  }
}

router.post('/import-estimate', auth, requireTechnician, insuranceOcrLimiter, roLimitGuard, importEstimateHandler);

router.put('/:id', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });

    const body = req.body || {};
    const vehicleFieldMap = {
      vehicle_year: 'year',
      vehicle_make: 'make',
      vehicle_model: 'model',
      vehicle_color: 'color',
      vehicle_plate: 'plate',
      vehicle_mileage: 'mileage',
      vin: 'vin',
    };
    const vehicleUpdates = {};
    for (const [incoming, column] of Object.entries(vehicleFieldMap)) {
      if (!Object.prototype.hasOwnProperty.call(body, incoming)) continue;
      let value = body[incoming];
      if (column === 'year' || column === 'mileage') {
        const parsed = Number.parseInt(value, 10);
        value = Number.isFinite(parsed) ? parsed : null;
      } else {
        value = String(value || '').trim() || null;
      }
      vehicleUpdates[column] = value;
    }

    if (Object.keys(vehicleUpdates).length > 0) {
      if (!ro.vehicle_id) return res.status(400).json({ error: 'No vehicle attached to this RO' });
      const vehicleKeys = Object.keys(vehicleUpdates);
      const vehicleVals = vehicleKeys.map((k) => vehicleUpdates[k]);
      const setVehicle = vehicleKeys.map((k, i) => `${k} = $${i + 1}`).join(', ');
      await dbRun(
        `UPDATE vehicles SET ${setVehicle} WHERE id = $${vehicleKeys.length + 1} AND shop_id = $${vehicleKeys.length + 2}`,
        [...vehicleVals, ro.vehicle_id, req.user.shop_id]
      );
    }

    const ALLOWED_RO_FIELDS = ['status','notes','tech_notes','assigned_to','estimate_amount','actual_amount','updated_at','insurance_company','adjuster_name','adjuster_phone','claim_number','insurance_claim_number','policy_number','is_drp','insurance_approved_amount','supplement_status','supplement_amount','supplement_notes','total_insurer_owed','deductible','auth_number','job_type','payment_type','insurer','adjuster_email','estimated_delivery','intake_date','customer_phone','parts_cost','labor_cost','sublet_cost','tax','total','deductible_waived','referral_fee','goodwill_repair_cost','damaged_panels','claim_status','true_profit'];
    const updates = Object.fromEntries(Object.entries(body).filter(([k]) => ALLOWED_RO_FIELDS.includes(k)));
    const statusChanged = Object.prototype.hasOwnProperty.call(updates, 'status') && updates.status !== ro.status;
    if (Object.keys(updates).length > 0) {
      // If true_profit is explicitly provided, use it as a manual override — skip auto-calculation
      if ((await selectedEconomics(req.user.shop_id, [ro.id])).has(String(ro.id))) {
        // Selected economics are immutable; generic edits cannot restore manual profit.
        delete updates.true_profit;
      } else if (!Object.prototype.hasOwnProperty.call(body, 'true_profit')) {
        const profit = await calculatePersistedProfit({ ...ro, ...updates, id: ro.id, shop_id: req.user.shop_id });
        updates.true_profit = profit.trueProfit;
      }
      updates.updated_at = new Date().toISOString();
      const updateKeys = Object.keys(updates);
      const updateVals = Object.values(updates);
      const setClauses = updateKeys.map((k, i) => `${k} = $${i + 1}`).join(', ');
      await dbRun(`UPDATE repair_orders SET ${setClauses} WHERE id = $${updateKeys.length + 1} AND shop_id = $${updateKeys.length + 2}`, [...updateVals, req.params.id, req.user.shop_id]);
    } else if (Object.keys(vehicleUpdates).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }
    if (statusChanged) {
      recordOwnerActivity({
        shopId: req.user.shop_id,
        roId: req.params.id,
        actor: req.user,
        eventType: 'status_changed',
        severity: updates.status === 'closed' ? 'critical' : 'important',
        summary: `${req.user.name || req.user.email || 'A team member'} moved ${ro.ro_number || 'RO'} from ${ro.status || 'unknown'} to ${updates.status}`,
        before: { status: ro.status },
        after: { status: updates.status },
      });
      queueStatusEmail(req.params.id, req.user.shop_id, updates.status);
      if (updates.status === 'closed') {
        queueClosedReviewEmail(req.params.id).catch(() => {});
        sendClosedPaidInvoiceEmail({ roId: req.params.id, shopId: req.user.shop_id }).catch(() => {});
        queueQuickBooksSync(req.params.id, req.user.shop_id);
      }
    }
    res.json(await enrichRO(await dbGet('SELECT * FROM repair_orders WHERE id = $1', [req.params.id])));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id/status', auth, requireTechnician, async (req, res) => {
  try {
    const { status, note, confirm_zero_settlement } = req.body || {};
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    if (confirm_zero_settlement !== undefined && (confirm_zero_settlement !== true || status !== 'closed')) {
      return res.status(400).json({ error: 'Zero balance settlement requires explicit confirmation to close' });
    }
    const ro = await withLockedRo(req.params.id, req.user.shop_id, async (client, lockedRo) => {
      // Only this explicit operation can satisfy the payment gate. SIU and all
      // other transition rules still run before any mutation.
      const transitionViolation = await assertStatusTransitionAllowed(
        confirm_zero_settlement === true ? { ...lockedRo, payment_status: 'paid' } : lockedRo,
        status, req.user
      );
      if (transitionViolation) throw new PaymentError(transitionViolation.error, transitionViolation.status);
      const now = new Date().toISOString();
      let historyNote = note || null;
      if (confirm_zero_settlement === true) {
        // Ticket amounts from schema.pg.sql and the legacy RO migrations, not
        // rates, percentages, mileage or flags. Missing nullable legacy amounts
        // are allowed; supplied amounts must be literal finite decimal zero.
        const headerMoneyFields = [
          'total', 'parts_cost', 'labor_cost', 'sublet_cost', 'tax',
          'amount_owed_cents', 'amount_paid_cents', 'paid_amount',
          'deductible', 'deductible_waived', 'referral_fee', 'goodwill_repair_cost',
          'true_profit', 'insurance_approved_amount', 'supplement_amount',
          'total_insurer_owed', 'estimate_amount', 'actual_amount',
        ];
        if (headerMoneyFields.some(field => {
          const value = lockedRo[field];
          return value != null && (!['number', 'string'].includes(typeof value) ||
            Object.is(value, -0) || !/^0+(?:\.0+)?$/.test(String(value).trim()));
        })) throw new PaymentError('Payment must be received before closing this RO', 400);
        const balance = await getPaymentBalance(client, lockedRo, { allowZeroBalance: true });
        if (balance.money.totalCents !== 0 || balance.paidCents !== 0 || balance.remainingCents !== 0) throw new PaymentError('Only a zero remaining balance can be settled and closed', 400);
        if (balance.hasOpenPayments || balance.occupiedCents !== 0) {
          throw new PaymentError('Cannot settle and close while a payment is open or requires reconciliation', 409);
        }
        // No reconciliation/provider call or ledger insertion: this records the
        // staff attestation, preserving existing paid cents and payment method.
        // Legacy payment_received_at is TEXT while updated_at is TIMESTAMPTZ;
        // separate parameters let PostgreSQL infer each column's own type.
        await client.query(`UPDATE repair_orders SET payment_status = 'paid', payment_received = 1,
          payment_received_at = $1, amount_paid_cents = $2, amount_owed_cents = $3, updated_at = $4
          WHERE id = $5 AND shop_id = $6`,
        [now, balance.paidCents, balance.money.totalCents, now, req.params.id, req.user.shop_id]);
        historyNote = 'Confirmed paid in full or settled at $0 balance; closed without charge';
        await client.query(`INSERT INTO audit_log (id, action, actor_id, target_shop_id, metadata, created_at)
          VALUES ($1, $2, $3, $4, $5, NOW())`,
        [uuidv4(), 'ro_zero_balance_settled_closed', req.user.id, req.user.shop_id, JSON.stringify({
          ro_id: lockedRo.id, from_status: lockedRo.status, to_status: status,
          previous_payment_status: lockedRo.payment_status, payment_status: 'paid',
          remaining_cents: balance.remainingCents, paid_cents: balance.paidCents,
          total_cents: balance.money.totalCents, explicit_confirmation: true,
        })]);
      }
      if (status === 'delivery' || status === 'total_loss') {
        await client.query('UPDATE repair_orders SET status = $1, updated_at = $2, actual_delivery = $3 WHERE id = $4 AND shop_id = $5', [status, now, now.split('T')[0], req.params.id, req.user.shop_id]);
      } else {
        await client.query('UPDATE repair_orders SET status = $1, updated_at = $2 WHERE id = $3 AND shop_id = $4', [status, now, req.params.id, req.user.shop_id]);
      }
      await client.query('INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)', [uuidv4(), req.params.id, lockedRo.status, status, req.user.id, historyNote]);
      return lockedRo;
    });
    const fromStatus = ro.status;
    recordOwnerActivity({
      shopId: req.user.shop_id,
      roId: req.params.id,
      actor: req.user,
      eventType: 'status_changed',
      severity: status === 'closed' ? 'critical' : 'important',
      summary: `${req.user.name || req.user.email || 'A team member'} moved ${ro.ro_number || 'RO'} from ${fromStatus || 'unknown'} to ${status}`,
      before: { status: fromStatus },
      after: { status },
    });
    notifyStatusChange(req.user.shop_id, { ...ro, id: req.params.id }, status);
    queueStatusSMS(req.params.id, req.user.shop_id, status);
    queueStatusEmail(req.params.id, req.user.shop_id, status);

    const updatedRO = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    res.json(await enrichRO(updatedRO));

    if (status === 'closed') {
      queueClosedReviewEmail(req.params.id).catch(() => {});
      sendClosedPaidInvoiceEmail({ roId: req.params.id, shopId: req.user.shop_id }).catch(() => {});
      queueQuickBooksSync(req.params.id, req.user.shop_id);
    }
  } catch (err) {
    res.status(err instanceof PaymentError ? err.status : 500).json({
      error: err instanceof PaymentError ? (err.status === 404 ? 'Not found' : err.message) : 'Could not update repair order status',
    });
  }
});

router.patch('/:id/assign', auth, requireTechnician, async (req, res) => {
  try {
    const { user_id } = req.body;
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });
    const nextAssignedTo = String(user_id || '').trim() || null;

    let nextAssignee = null;
    if (nextAssignedTo) {
      nextAssignee = await dbGet('SELECT id, name FROM users WHERE id = $1 AND shop_id = $2', [nextAssignedTo, req.user.shop_id]);
      if (!nextAssignee) return res.status(400).json({ error: 'Invalid user_id for this shop' });
    }

    const actorRole = String(req.user.role || '').toLowerCase();
    const actorIsTechRole = ['technician', 'employee', 'staff'].includes(actorRole);
    const mismatchOverride = actorIsTechRole && !!ro.assigned_to && ro.assigned_to !== req.user.id;

    await dbRun('UPDATE repair_orders SET assigned_to = $1, updated_at = $2 WHERE id = $3 AND shop_id = $4', [nextAssignedTo, new Date().toISOString(), req.params.id, req.user.shop_id]);
    recordOwnerActivity({
      shopId: req.user.shop_id,
      roId: req.params.id,
      actor: req.user,
      eventType: 'assignment_changed',
      severity: mismatchOverride ? 'important' : 'info',
      summary: `${req.user.name || req.user.email || 'A team member'} changed assignment on ${ro.ro_number || 'RO'} to ${nextAssignee?.name || 'Unassigned'}`,
      before: { assigned_to: ro.assigned_to || null },
      after: { assigned_to: nextAssignedTo },
    });
    const updated = await dbGet('SELECT * FROM repair_orders WHERE id = $1', [req.params.id]);

    if (mismatchOverride) {
      try {
        const [actor, previousAssignee] = await Promise.all([
          dbGet('SELECT name FROM users WHERE id = $1', [req.user.id]),
          dbGet('SELECT name FROM users WHERE id = $1', [ro.assigned_to]),
        ]);
        const actorName = actor?.name || 'Tech';
        const previousName = previousAssignee?.name || 'another tech';
        const nextName = nextAssignee?.name || 'Unassigned';
        const title = 'Assigned Tech Override Alert';
        const body = `${actorName} updated technician assignment on RO #${ro.ro_number || 'N/A'} while not being the assigned tech (${previousName}). New assignment: ${nextName}.`;
        await notifyUsersByRole(req.user.shop_id, ['owner', 'admin'], 'assignment_override', title, body, req.params.id);
      } catch (notifyErr) {
        console.error('[Notification] assignment override alert failed:', notifyErr.message);
      }
    }

    res.json(await enrichRO(updated));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/:id', auth, requireTechnician, async (req, res) => {
  try {
    const { status, note, ...otherFields } = req.body || {};
    const ro = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    if (!ro) return res.status(404).json({ error: 'Not found' });

    if (!status) {
      const hasVinUpdate = Object.prototype.hasOwnProperty.call(otherFields, 'vin');
      const { vin, ...nonVinFields } = otherFields;
      const ALLOWED_PATCH_FIELDS = ['tech_notes','damaged_panels','claim_status','notes','estimated_delivery','actual_delivery','pickup_type'];
      const updates = Object.fromEntries(Object.entries(nonVinFields).filter(([k]) => ALLOWED_PATCH_FIELDS.includes(k)));
      if (!hasVinUpdate && Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields to update' });

      if (hasVinUpdate) {
        if (!ro.vehicle_id) return res.status(400).json({ error: 'No vehicle attached to this RO' });
        const normalizedVin = String(vin || '').trim() || null;
        await dbRun(
          'UPDATE vehicles SET vin = $1 WHERE id = $2 AND shop_id = $3',
          [normalizedVin, ro.vehicle_id, req.user.shop_id]
        );
      }

      // Claim status business logic
      if (updates.claim_status) {
        const now = new Date().toISOString();
        if (updates.claim_status === 'total_loss') {
          updates.status = 'total_loss';
          updates.storage_hold = true;
          if (!ro.storage_start_date) {
            updates.storage_start_date = now.slice(0, 10);
          }
          await dbRun('INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)',
            [uuidv4(), req.params.id, ro.status, 'total_loss', req.user.id, 'Claim marked as Total Loss; storage hold enabled']);
          notifyStatusChange(req.user.shop_id, { ...ro, id: req.params.id }, 'total_loss');
          queueStatusSMS(req.params.id, req.user.shop_id, 'total_loss');
          recordOwnerActivity({
            shopId: req.user.shop_id,
            roId: req.params.id,
            actor: req.user,
            eventType: 'claim_status_changed',
            severity: 'critical',
            summary: `${req.user.name || req.user.email || 'A team member'} marked ${ro.ro_number || 'RO'} as total loss`,
            before: { claim_status: ro.claim_status, status: ro.status },
            after: { claim_status: 'total_loss', status: 'total_loss' },
          });
        } else if (updates.claim_status === 'siu') {
          updates.pre_siu_status = ro.status; // remember where we were
          updates.status = 'siu_hold';
          await dbRun('INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)',
            [uuidv4(), req.params.id, ro.status, 'siu_hold', req.user.id, 'Claim placed under SIU investigation']);
          notifyStatusChange(req.user.shop_id, { ...ro, id: req.params.id }, 'siu_hold');
          queueStatusSMS(req.params.id, req.user.shop_id, 'siu_hold');
          recordOwnerActivity({
            shopId: req.user.shop_id,
            roId: req.params.id,
            actor: req.user,
            eventType: 'claim_status_changed',
            severity: 'critical',
            summary: `${req.user.name || req.user.email || 'A team member'} placed ${ro.ro_number || 'RO'} under SIU hold`,
            before: { claim_status: ro.claim_status, status: ro.status },
            after: { claim_status: 'siu', status: 'siu_hold' },
          });
        } else if (updates.claim_status === 'approved') {
          const latestNonHoldStatus = !ro.pre_siu_status && (ro.status === 'siu_hold' || ro.status === 'total_loss')
            ? await dbGet(
                `SELECT l.to_status
                 FROM job_status_log l
                 JOIN repair_orders scoped_ro ON scoped_ro.id = l.ro_id AND scoped_ro.shop_id = $2
                 WHERE l.ro_id = $1
                   AND l.to_status NOT IN ('siu_hold', 'total_loss')
                 ORDER BY l.created_at DESC
                 LIMIT 1`,
                [req.params.id, req.user.shop_id]
              )
            : null;
          const resumeStatus = ro.pre_siu_status || latestNonHoldStatus?.to_status || (ro.status === 'siu_hold' || ro.status === 'total_loss' ? 'approval' : ro.status);
          updates.status = resumeStatus;
          updates.pre_siu_status = null;
          await dbRun('INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)',
            [uuidv4(), req.params.id, ro.status, resumeStatus, req.user.id, 'Claim approved for work — workflow resumed']);
          notifyStatusChange(req.user.shop_id, { ...ro, id: req.params.id }, resumeStatus);
          queueStatusSMS(req.params.id, req.user.shop_id, 'approval');
          recordOwnerActivity({
            shopId: req.user.shop_id,
            roId: req.params.id,
            actor: req.user,
            eventType: 'claim_status_changed',
            severity: 'important',
            summary: `${req.user.name || req.user.email || 'A team member'} approved claim workflow on ${ro.ro_number || 'RO'}`,
            before: { claim_status: ro.claim_status, status: ro.status },
            after: { claim_status: 'approved', status: resumeStatus },
          });
        }
      }

      updates.updated_at = new Date().toISOString();
      const updateKeys = Object.keys(updates);
      const updateVals = Object.values(updates);
      const setClauses = updateKeys.map((k, i) => `${k} = $${i + 1}`).join(', ');
      await dbRun(`UPDATE repair_orders SET ${setClauses} WHERE id = $${updateKeys.length + 1} AND shop_id = $${updateKeys.length + 2}`, [...updateVals, req.params.id, req.user.shop_id]);
      return res.json(await enrichRO(await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id])));
    }

    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });

    const transitionViolation = await assertStatusTransitionAllowed(ro, status, req.user);
    if (transitionViolation) return res.status(transitionViolation.status).json({ error: transitionViolation.error });

    const fromStatus = ro.status;
    const now = new Date().toISOString();
    if (status === 'delivery' || status === 'total_loss') {
      await dbRun('UPDATE repair_orders SET status = $1, updated_at = $2, actual_delivery = $3 WHERE id = $4 AND shop_id = $5', [status, now, now.split('T')[0], req.params.id, req.user.shop_id]);
    } else {
      await dbRun('UPDATE repair_orders SET status = $1, updated_at = $2 WHERE id = $3 AND shop_id = $4', [status, now, req.params.id, req.user.shop_id]);
    }
    await dbRun('INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)', [uuidv4(), req.params.id, fromStatus, status, req.user.id, note || null]);
    recordOwnerActivity({
      shopId: req.user.shop_id,
      roId: req.params.id,
      actor: req.user,
      eventType: 'status_changed',
      severity: status === 'closed' ? 'critical' : 'important',
      summary: `${req.user.name || req.user.email || 'A team member'} moved ${ro.ro_number || 'RO'} from ${fromStatus || 'unknown'} to ${status}`,
      before: { status: fromStatus },
      after: { status },
    });
    notifyStatusChange(req.user.shop_id, { ...ro, id: req.params.id }, status);
    queueStatusSMS(req.params.id, req.user.shop_id, status);
    queueStatusEmail(req.params.id, req.user.shop_id, status);

    const updatedRO = await dbGet('SELECT * FROM repair_orders WHERE id = $1', [req.params.id]);
    res.json(await enrichRO(updatedRO));

    if (status === 'closed') {
      queueClosedReviewEmail(req.params.id).catch(() => {});
      sendClosedPaidInvoiceEmail({ roId: req.params.id, shopId: req.user.shop_id }).catch(() => {});
      queueQuickBooksSync(req.params.id, req.user.shop_id);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/approve-estimate', auth, requireTechnician, async (req, res) => {
  try {
    const ro = await withLockedRo(req.params.id, req.user.shop_id, async (client, lockedRo) => {
      const now = new Date().toISOString();
      await client.query('UPDATE repair_orders SET estimate_approved_at = $1, estimate_approved_by = $2, updated_at = $3 WHERE id = $4 AND shop_id = $5', [now, req.user.id, now, req.params.id, req.user.shop_id]);
      return lockedRo;
    });
    const updatedRO = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    res.json(await enrichRO(updatedRO));

    setImmediate(async () => {
      try {
        const shopUser = await dbGet('SELECT u.name, u.email FROM users u WHERE u.id = $1', [req.user.id]);
        const shopUsers = await dbAll('SELECT u.id, u.email FROM users u WHERE u.shop_id = $1 AND u.role IN ($2, $3)', [req.user.shop_id, 'owner', 'admin']);
        if (shopUsers && shopUsers.length > 0) {
          const managerEmails = shopUsers.map(u => u.email).filter(e => e);
          const estimateApprovedHtml = `<p>Estimate approved by ${shopUser?.name || 'Team Member'}.</p><p>RO: ${ro.ro_number}</p>`;
          for (const email of managerEmails) {
            await sendMail(email, `Estimate Approved - ${ro.ro_number}`, estimateApprovedHtml, ro.shop_id).catch(e => console.error('[Email] Manager notification failed:', e.message));
          }
        }
      } catch (err) {
        console.error(`[Email] Estimate approval notification failed for RO ${req.params.id}:`, err.message);
      }
    });
  } catch (err) {
    res.status(err instanceof PaymentError ? err.status : 500).json({ error: err instanceof PaymentError ? err.message : 'Could not approve repair order' });
  }
});

router.post('/:id/mark-paid', auth, requireTechnician, async (req, res) => {
  try {
    const { payment_method } = req.body || {};
    const method = payment_method || 'cash';
    const ro = await withLockedRo(req.params.id, req.user.shop_id, async (client, lockedRo) => {
      await reconcileLocked(client, lockedRo, { actorId: req.user.id, reason: 'mark_paid' });
      let balance;
      try { balance = await getPaymentBalance(client, lockedRo); }
      catch (error) { if (error instanceof PaymentError) return error; throw error; }
      if (balance.hasOpenPayments || balance.occupiedCents > 0) {
        return new PaymentError('Cannot mark paid while a payment is open or requires reconciliation', 409);
      }
      const now = new Date().toISOString();
      // The money and event commit together; provider reservations use this lock too.
      await client.query(
        `UPDATE repair_orders
         SET payment_received = 1, payment_received_at = $1, payment_method = $2,
             payment_status = $3, amount_paid_cents = $4, amount_owed_cents = $5, updated_at = $6
         WHERE id = $7 AND shop_id = $8`,
        [now, method, 'paid', balance.money.totalCents, balance.money.totalCents, now, req.params.id, req.user.shop_id]
      );
      await client.query(
        'INSERT INTO job_status_log (id, ro_id, from_status, to_status, changed_by, note) VALUES ($1, $2, $3, $4, $5, $6)',
        [uuidv4(), req.params.id, lockedRo.status, lockedRo.status, req.user.id, `Payment received (${method})`]
      );
      return lockedRo;
    });
    notifyUsersByRole(
      req.user.shop_id,
      ['owner'],
      'payment',
      'Payment Received',
      `Payment was marked received for RO #${ro.ro_number || 'N/A'}.`,
      req.params.id
    ).catch(() => {});

    const updatedRO = await dbGet('SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2', [req.params.id, req.user.shop_id]);
    res.json(await enrichRO(updatedRO));

    // Send paid invoice email immediately on payment
    sendClosedPaidInvoiceEmail({ roId: req.params.id, shopId: req.user.shop_id }).catch(() => {});
    // QB sync on payment event
    queueQuickBooksSync(req.params.id, req.user.shop_id);
    // Review email and closed-status email fire only when RO is actually closed (via status change)
  } catch (err) {
    res.status(err instanceof PaymentError ? err.status : 500).json({
      error: err instanceof PaymentError ? err.message : 'Could not mark repair order paid',
    });
  }
});

router.delete('/:id', auth, requireTechnician, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const params = [req.params.id, req.user.shop_id];
    // Serialize with draft saves, revision commits and approval decisions.
    const ro = (await client.query(
      'SELECT * FROM repair_orders WHERE id = $1 AND shop_id = $2 FOR UPDATE', params
    )).rows[0];
    if (!ro) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Not found' });
    }
    const exists = async table => (await client.query('SELECT to_regclass($1) AS relation', [table])).rows[0].relation;
    // Evidence, not the actor's rank or a positive payment sum, decides deletability.
    // SELECT * tolerates the optional legacy approval/payment columns on TEXT/UUID ROs.
    let protectedHistory = ['paid', 'succeeded', 'partial', 'pending'].includes(String(ro.payment_status || '').trim().toLowerCase()) ||
      ro.payment_received === true || Number(ro.payment_received) > 0 || Number(ro.amount_paid_cents) > 0 ||
      Number(ro.paid_amount) > 0 || !!ro.paid_at || !!ro.payment_received_at || !!ro.stripe_payment_intent_id ||
      !!ro.estimate_approved_at || !!ro.estimate_approved_by || ro.insurance_approved_amount != null ||
      ['approved', 'accepted', 'signed'].includes(String(ro.estimate_status || '').trim().toLowerCase()) ||
      ['approved', 'signed'].includes(String(ro.status || '').trim().toLowerCase());
    for (const [table, predicate] of [
      ['ro_payments', 'TRUE'], // Includes zero successes, failures and all financial history.
      ['ro_payment_attempts', 'TRUE'], // Never discard even a failed/settled reservation.
      ['estimate_approval_links', "responded_at IS NOT NULL AND COALESCE(decline_reason, '') = ''"],
      ['ro_panel_estimator_approval_events', "kind = 'decision' AND decision = 'approve'"],
      ['claim_links', 'TRUE'], // Issued carrier assessments can carry approved money.
      // Retain every issued agreement, including pending signatures and voided history.
      // Agreement signing locks its own request; refusing all requests closes that race.
      ['agreement_requests', 'TRUE'],
    ]) {
      if (await exists(table)) {
        const evidence = await client.query(`SELECT 1 FROM ${table}
          WHERE ro_id = $1 AND shop_id = $2 AND (${predicate}) LIMIT 1`, params);
        protectedHistory ||= evidence.rowCount > 0;
      }
    }
    if (protectedHistory) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Cannot delete a repair order with payment history, a payment reservation, approval or claim history, or an issued or signed agreement' });
    }
    if (await exists('ro_panel_estimator_drafts')) {
      const draft = (await client.query(
        'SELECT 1 FROM ro_panel_estimator_drafts WHERE ro_id = $1 AND shop_id = $2', params
      )).rowCount;
      if (draft) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'PANEL_REVISION_CONFLICT' });
      }
    }

    // Fixed table names only. Optional absent tables are checked before SQL, never
    // ignored after an error that would leave PostgreSQL's transaction aborted.
    for (const [table, tenantColumn] of [
      ['job_status_log', false], ['estimate_approval_links', true],
      ['ro_comms', true], ['portal_tokens', true], ['sms_messages', true],
      ['ro_internal_notes', true], ['ro_supplements', true], ['ro_photos', false],
      ['estimate_line_items', true], ['parts_requests', false], ['parts_orders', true],
    ]) {
      if (!await exists(table)) continue;
      await client.query(`DELETE FROM ${table} WHERE ro_id = $1
        ${tenantColumn ? 'AND shop_id = $2' : ''}
        AND ro_id::text IN (SELECT id::text FROM repair_orders WHERE id::text = $1::text AND shop_id::text = $2::text)`, params);
    }
    await client.query('DELETE FROM repair_orders WHERE id = $1 AND shop_id = $2', params);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { err.rollbackError = rollbackError; }
    }
    res.status(500).json({ error: 'Could not delete repair order' });
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
module.exports.importEstimateHandler = importEstimateHandler;
