// POST /api/tabungan/approve { paymentId }
// Server-side approval for Tabungan activation and top-up payments. The
// payment is read back from the Pi Platform API and checked against the
// Tabungan rules before it is approved, so a tampered frontend cannot
// activate for less than 2 Pi or top up without the 1 Pi admin fee.
import {
  verifyPiUser,
  piApi,
  getSql,
  ensureSchema,
  sendError,
  validateSavingsPayment,
  HttpError,
} from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const paymentId = req.body && req.body.paymentId;
    if (!paymentId || typeof paymentId !== 'string') {
      throw new HttpError(400, 'payment_id_required');
    }
    const user = await verifyPiUser(req);
    const payment = await piApi(`/payments/${encodeURIComponent(paymentId)}`, {
      errorCode: 'pi_payment_lookup_failed',
    });
    const checked = validateSavingsPayment(payment, user);

    const sql = await getSql();
    await ensureSchema(sql);
    const accounts = await sql`
      SELECT status FROM kpca_savings_accounts WHERE pi_uid = ${user.uid}`;
    const accountStatus = accounts.length ? accounts[0].status : null;
    if (checked.kind === 'tabungan_activation' && accountStatus === 'active') {
      throw new HttpError(409, 'account_already_active');
    }
    if (checked.kind === 'tabungan_topup' && accountStatus !== 'active') {
      throw new HttpError(409, 'account_not_active');
    }

    const inserted = await sql`
      INSERT INTO kpca_savings_payments
        (payment_id, pi_uid, pi_username, kind, amount_stroops, status)
      VALUES (${paymentId}, ${user.uid}, ${user.username}, ${checked.kind},
              ${checked.amountStroops}, 'approved')
      ON CONFLICT (payment_id) DO NOTHING
      RETURNING payment_id`;
    if (!inserted.length) {
      const existing = await sql`
        SELECT pi_uid, kind, amount_stroops, status
        FROM kpca_savings_payments WHERE payment_id = ${paymentId}`;
      const row = existing[0];
      if (!row || row.pi_uid !== user.uid || row.kind !== checked.kind ||
          Number(row.amount_stroops) !== checked.amountStroops) {
        throw new HttpError(409, 'payment_already_recorded_differently');
      }
      if (row.status === 'completed') {
        return res.status(200).json({ ok: true, alreadyCompleted: true });
      }
    }

    if (!(payment.status && payment.status.developer_approved)) {
      await piApi(`/payments/${encodeURIComponent(paymentId)}/approve`, {
        method: 'POST',
        errorCode: 'pi_approve_failed',
      });
    }
    return res.status(200).json({ ok: true, kind: checked.kind });
  } catch (error) {
    return sendError(res, error);
  }
}
