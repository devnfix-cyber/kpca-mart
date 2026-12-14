// KPCA Mart: shared helpers for the Tabungan KPCA ledger backend.
// Amounts are stored as integer stroops (1 Pi = 10,000,000 stroops) so the
// ledger never drifts from floating point rounding.
// Secrets stay in Vercel environment variables: PI_API_KEY and DATABASE_URL.

export const STROOPS_PER_PI = 10_000_000;
export const ACTIVATION_PI = 2;
export const TOPUP_ADMIN_FEE_PI = 1;
export const MAX_TOPUP_PI = 10_000;
export const KAS_UID = '__kas_kpca__';
export const HOLD_UID = '__hold_penarikan__';
export const ADMIN_USERNAMES = ['aynrw', 'ramanerayi'];

const PI_API_BASE = 'https://api.minepi.com/v2';

export class HttpError extends Error {
  constructor(status, error, detail) {
    super(error);
    this.status = status;
    this.error = error;
    this.detail = detail;
  }
}

export function cleanUsername(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

// Convert a Pi amount (number from the Pi Platform API or the frontend) to
// integer stroops. Rejects anything with more than 7 decimal places.
export function piToStroops(amount) {
  const n = typeof amount === 'string' ? Number(amount) : amount;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    throw new HttpError(400, 'amount_invalid');
  }
  const stroops = Math.round(n * STROOPS_PER_PI);
  if (Math.abs(n * STROOPS_PER_PI - stroops) > 0.001) {
    throw new HttpError(400, 'amount_too_precise');
  }
  if (!Number.isSafeInteger(stroops)) {
    throw new HttpError(400, 'amount_too_large');
  }
  return stroops;
}

export function stroopsToPi(stroops) {
  return Number(stroops) / STROOPS_PER_PI;
}

// Validate a Pi User-to-App payment object against the Tabungan rules and the
// verified user. Returns how the payment splits between the member balance
// and the KPCA cash account. The frontend must set metadata.kind to
// 'tabungan_activation' or 'tabungan_topup' in Pi.createPayment.
export function validateSavingsPayment(payment, user) {
  if (!payment || typeof payment !== 'object') {
    throw new HttpError(502, 'pi_payment_missing');
  }
  if (payment.user_uid !== user.uid) {
    throw new HttpError(403, 'payment_user_mismatch');
  }
  const status = payment.status || {};
  if (status.cancelled || status.user_cancelled) {
    throw new HttpError(409, 'payment_cancelled');
  }
  const kind = payment.metadata && payment.metadata.kind;
  const amountStroops = piToStroops(payment.amount);
  if (kind === 'tabungan_activation') {
    if (amountStroops !== ACTIVATION_PI * STROOPS_PER_PI) {
      throw new HttpError(400, 'activation_amount_must_be_2_pi');
    }
    return { kind, amountStroops, netStroops: 0, kasStroops: amountStroops };
  }
  if (kind === 'tabungan_topup') {
    const feeStroops = TOPUP_ADMIN_FEE_PI * STROOPS_PER_PI;
    if (amountStroops <= feeStroops) {
      throw new HttpError(400, 'topup_must_exceed_1_pi_admin_fee');
    }
    if (amountStroops > MAX_TOPUP_PI * STROOPS_PER_PI) {
      throw new HttpError(400, 'topup_too_large');
    }
    return {
      kind,
      amountStroops,
      netStroops: amountStroops - feeStroops,
      kasStroops: feeStroops,
    };
  }
  throw new HttpError(400, 'payment_kind_unknown');
}

// Verify the Pi access token the frontend sends as a Bearer token. The
// username and uid from the frontend are never trusted on their own.
export async function verifyPiUser(req) {
  const header = (req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) throw new HttpError(401, 'pi_token_required');
  let r;
  try {
    r = await fetch(`${PI_API_BASE}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (e) {
    throw new HttpError(502, 'pi_platform_unreachable');
  }
  if (!r.ok) throw new HttpError(401, 'pi_token_invalid');
  const me = await r.json().catch(() => ({}));
  const uid = me.uid || (me.user && me.user.uid);
  const username = cleanUsername(me.username || (me.user && me.user.username));
  if (!uid || !username) throw new HttpError(401, 'pi_token_invalid');
  return { uid: String(uid), username };
}

export async function piApi(path, options = {}) {
  const apiKey = process.env.PI_API_KEY;
  if (!apiKey) throw new HttpError(500, 'pi_api_key_not_configured');
  let r;
  try {
    r = await fetch(`${PI_API_BASE}${path}`, {
      method: options.method || 'GET',
      headers: {
        Authorization: `Key ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch (e) {
    throw new HttpError(502, 'pi_platform_unreachable');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new HttpError(r.status, options.errorCode || 'pi_api_failed', data);
  }
  return data;
}

export async function getSql() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new HttpError(500, 'database_not_configured');
  const { neon } = await import('@neondatabase/serverless');
  return neon(url);
}

export async function ensureSchema(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS kpca_savings_accounts (
      pi_uid TEXT PRIMARY KEY,
      pi_username TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      balance_stroops BIGINT NOT NULL DEFAULT 0 CHECK (balance_stroops >= 0),
      activated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS kpca_savings_payments (
      payment_id TEXT PRIMARY KEY,
      pi_uid TEXT NOT NULL,
      pi_username TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount_stroops BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'approved',
      txid TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS kpca_savings_ledger (
      id BIGSERIAL PRIMARY KEY,
      pi_uid TEXT NOT NULL,
      pi_username TEXT NOT NULL,
      kind TEXT NOT NULL,
      delta_stroops BIGINT NOT NULL,
      balance_after_stroops BIGINT NOT NULL,
      payment_id TEXT,
      order_number TEXT,
      withdrawal_id TEXT,
      txid TEXT,
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS kpca_savings_ledger_payment_kind_uidx
      ON kpca_savings_ledger (payment_id, pi_uid, kind)
      WHERE payment_id IS NOT NULL`;
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS kpca_savings_ledger_spend_order_uidx
      ON kpca_savings_ledger (order_number)
      WHERE kind = 'spend' AND order_number IS NOT NULL`;
  await sql`
    CREATE TABLE IF NOT EXISTS kpca_savings_withdrawals (
      id TEXT PRIMARY KEY,
      pi_uid TEXT NOT NULL,
      pi_username TEXT NOT NULL,
      client_key TEXT NOT NULL,
      amount_stroops BIGINT NOT NULL CHECK (amount_stroops > 0),
      status TEXT NOT NULL DEFAULT 'pending',
      payment_id TEXT,
      txid TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at TIMESTAMPTZ,
      UNIQUE (pi_uid, client_key)
    )`;
  await sql`
    INSERT INTO kpca_savings_accounts (pi_uid, pi_username, status)
    VALUES (${KAS_UID}, 'kas-kpca', 'system'), (${HOLD_UID}, 'hold-penarikan', 'system')
    ON CONFLICT (pi_uid) DO NOTHING`;
}

export function sendError(res, error) {
  if (error instanceof HttpError) {
    const body = { error: error.error };
    if (error.detail !== undefined) body.detail = error.detail;
    return res.status(error.status).json(body);
  }
  return res.status(500).json({
    error: 'tabungan_failed',
    detail: String((error && error.message) || error),
  });
}

export function accountView(row, username) {
  if (!row) {
    return {
      piUsername: username || null,
      status: 'belum_aktif',
      balancePi: 0,
      activatedAt: null,
    };
  }
  return {
    piUsername: row.pi_username,
    status: row.status,
    balancePi: stroopsToPi(row.balance_stroops),
    activatedAt: row.activated_at,
  };
}
