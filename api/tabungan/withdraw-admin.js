// POST /api/tabungan/withdraw-admin { withdrawalId, action, txid }
// Admin-only resolution of a pending withdrawal. The admin identity is the
// verified Pi username from the access token, never a query parameter.
// action 'complete': the payout reached the member Pi Wallet, the hold is
// released and the txid is recorded. action 'fail': the payout did not go
// through, the full amount returns to the member balance, no fee either way.
import {
  verifyPiUser,
  getSql,
  ensureSchema,
  sendError,
  stroopsToPi,
  ADMIN_USERNAMES,
  HOLD_UID,
  HttpError,
} from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const withdrawalId = String((req.body && req.body.withdrawalId) || '').trim();
    const action = String((req.body && req.body.action) || '').trim();
    const txid = String((req.body && req.body.txid) || '').trim() || null;
    if (!withdrawalId) throw new HttpError(400, 'withdrawal_id_required');
    if (action !== 'complete' && action !== 'fail') {
      throw new HttpError(400, 'action_must_be_complete_or_fail');
    }
    if (action === 'complete' && !txid) {
      throw new HttpError(400, 'txid_required_for_complete');
    }
    const user = await verifyPiUser(req);
    if (!ADMIN_USERNAMES.includes(user.username)) {
      throw new HttpError(403, 'admin_only');
    }
    const sql = await getSql();
    await ensureSchema(sql);

    if (action === 'complete') {
      const rows = await sql`
        WITH wd AS (
          UPDATE kpca_savings_withdrawals
          SET status = 'completed', txid = ${txid}, resolved_at = now()
          WHERE id = ${withdrawalId} AND status = 'pending'
          RETURNING id, pi_uid, pi_username, amount_stroops
        ),
        hold_acct AS (
          UPDATE kpca_savings_accounts a
          SET balance_stroops = a.balance_stroops - w.amount_stroops, updated_at = now()
          FROM wd w
          WHERE a.pi_uid = ${HOLD_UID}
          RETURNING a.pi_uid, a.pi_username, a.balance_stroops, w.amount_stroops
        ),
        hold_led AS (
          INSERT INTO kpca_savings_ledger
            (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
             withdrawal_id, txid, note)
          SELECT pi_uid, pi_username, 'withdrawal_paid', -amount_stroops,
                 balance_stroops, ${withdrawalId}, ${txid},
                 'Penarikan saldo Tabungan dibayar ke Pi Wallet anggota'
          FROM hold_acct
          RETURNING id
        ),
        user_led AS (
          INSERT INTO kpca_savings_ledger
            (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
             withdrawal_id, txid, note)
          SELECT w.pi_uid, w.pi_username, 'withdrawal_completed', 0,
                 a.balance_stroops, ${withdrawalId}, ${txid},
                 'Penarikan saldo Tabungan selesai tanpa potongan'
          FROM wd w
          JOIN kpca_savings_accounts a ON a.pi_uid = w.pi_uid
          RETURNING id
        )
        SELECT (SELECT amount_stroops FROM wd) AS amount_stroops`;
      if (rows[0].amount_stroops === null || rows[0].amount_stroops === undefined) {
        throw new HttpError(409, 'withdrawal_not_pending');
      }
      return res.status(200).json({
        ok: true,
        status: 'completed',
        amountPi: stroopsToPi(rows[0].amount_stroops),
      });
    }

    const rows = await sql`
      WITH wd AS (
        UPDATE kpca_savings_withdrawals
        SET status = 'failed', resolved_at = now()
        WHERE id = ${withdrawalId} AND status = 'pending'
        RETURNING id, pi_uid, pi_username, amount_stroops
      ),
      hold_acct AS (
        UPDATE kpca_savings_accounts a
        SET balance_stroops = a.balance_stroops - w.amount_stroops, updated_at = now()
        FROM wd w
        WHERE a.pi_uid = ${HOLD_UID}
        RETURNING a.pi_uid, a.pi_username, a.balance_stroops, w.amount_stroops
      ),
      user_acct AS (
        UPDATE kpca_savings_accounts a
        SET balance_stroops = a.balance_stroops + w.amount_stroops, updated_at = now()
        FROM wd w
        WHERE a.pi_uid = w.pi_uid
        RETURNING a.pi_uid, a.pi_username, a.balance_stroops, w.amount_stroops
      ),
      hold_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           withdrawal_id, note)
        SELECT pi_uid, pi_username, 'withdrawal_refund_out', -amount_stroops,
               balance_stroops, ${withdrawalId},
               'Payout penarikan gagal, dana dikembalikan ke saldo anggota'
        FROM hold_acct
        RETURNING id
      ),
      user_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           withdrawal_id, note)
        SELECT pi_uid, pi_username, 'withdrawal_refund', amount_stroops,
               balance_stroops, ${withdrawalId},
               'Penarikan gagal, saldo kembali penuh tanpa potongan'
        FROM user_acct
        RETURNING id
      )
      SELECT (SELECT amount_stroops FROM wd) AS amount_stroops`;
    if (rows[0].amount_stroops === null || rows[0].amount_stroops === undefined) {
      throw new HttpError(409, 'withdrawal_not_pending');
    }
    return res.status(200).json({
      ok: true,
      status: 'failed',
      amountPi: stroopsToPi(rows[0].amount_stroops),
    });
  } catch (error) {
    return sendError(res, error);
  }
}
