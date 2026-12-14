// POST /api/tabungan/spend { orderNumber, amountPi }
// Pays for a KPCA Mart order from the member's Tabungan balance. The debit
// only happens when the account is active and the balance covers the total,
// and each order number can be charged once, so a retried checkout cannot
// double-charge. The amount moves to the KPCA cash account in the ledger.
import {
  verifyPiUser,
  getSql,
  ensureSchema,
  sendError,
  piToStroops,
  stroopsToPi,
  KAS_UID,
  HttpError,
} from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const orderNumber = String((req.body && req.body.orderNumber) || '').trim();
    if (!orderNumber || orderNumber.length > 64) {
      throw new HttpError(400, 'order_number_required');
    }
    const amountStroops = piToStroops(req.body && req.body.amountPi);
    const user = await verifyPiUser(req);
    const sql = await getSql();
    await ensureSchema(sql);

    const existing = await sql`
      SELECT pi_uid, balance_after_stroops FROM kpca_savings_ledger
      WHERE kind = 'spend' AND order_number = ${orderNumber}`;
    if (existing.length) {
      if (existing[0].pi_uid !== user.uid) {
        throw new HttpError(409, 'order_already_paid_by_other_account');
      }
      return res.status(200).json({
        ok: true,
        alreadyRecorded: true,
        balancePi: stroopsToPi(existing[0].balance_after_stroops),
      });
    }

    const rows = await sql`
      WITH debit AS (
        UPDATE kpca_savings_accounts
        SET balance_stroops = balance_stroops - ${amountStroops}, updated_at = now()
        WHERE pi_uid = ${user.uid}
          AND status = 'active'
          AND balance_stroops >= ${amountStroops}
        RETURNING pi_uid, pi_username, balance_stroops
      ),
      kas_acct AS (
        UPDATE kpca_savings_accounts
        SET balance_stroops = balance_stroops + ${amountStroops}, updated_at = now()
        WHERE pi_uid = ${KAS_UID} AND EXISTS (SELECT 1 FROM debit)
        RETURNING pi_uid, pi_username, balance_stroops
      ),
      user_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           order_number, note)
        SELECT pi_uid, pi_username, 'spend', ${-amountStroops},
               balance_stroops, ${orderNumber}, 'Belanja KPCA Mart pakai saldo Tabungan'
        FROM debit
        RETURNING id
      ),
      kas_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           order_number, note)
        SELECT pi_uid, pi_username, 'spend_income', ${amountStroops},
               balance_stroops, ${orderNumber}, 'Penerimaan belanja saldo Tabungan'
        FROM kas_acct
        RETURNING id
      )
      SELECT (SELECT balance_stroops FROM debit) AS balance_stroops`;

    if (rows[0].balance_stroops === null || rows[0].balance_stroops === undefined) {
      const accounts = await sql`
        SELECT status, balance_stroops FROM kpca_savings_accounts
        WHERE pi_uid = ${user.uid}`;
      if (!accounts.length || accounts[0].status !== 'active') {
        throw new HttpError(409, 'account_not_active');
      }
      throw new HttpError(402, 'insufficient_balance', {
        balancePi: stroopsToPi(accounts[0].balance_stroops),
      });
    }
    return res.status(200).json({
      ok: true,
      alreadyRecorded: false,
      balancePi: stroopsToPi(rows[0].balance_stroops),
    });
  } catch (error) {
    return sendError(res, error);
  }
}
