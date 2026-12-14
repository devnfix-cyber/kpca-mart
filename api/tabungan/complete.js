// POST /api/tabungan/complete { paymentId, txid }
// Completes a Tabungan activation or top-up payment on the Pi Platform API,
// then writes the ledger exactly once. The payment row is the idempotency
// key: calling this twice for the same payment never credits twice.
// Activation: 2 Pi to KPCA cash, account becomes active, balance unchanged.
// Top-up: amount minus 1 Pi admin fee to the member balance, 1 Pi to cash.
import {
  verifyPiUser,
  piApi,
  getSql,
  ensureSchema,
  sendError,
  validateSavingsPayment,
  stroopsToPi,
  KAS_UID,
  HttpError,
} from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const paymentId = req.body && req.body.paymentId;
    const txid = req.body && req.body.txid;
    if (!paymentId || typeof paymentId !== 'string') {
      throw new HttpError(400, 'payment_id_required');
    }
    if (!txid || typeof txid !== 'string') {
      throw new HttpError(400, 'txid_required');
    }
    const user = await verifyPiUser(req);
    let payment = await piApi(`/payments/${encodeURIComponent(paymentId)}`, {
      errorCode: 'pi_payment_lookup_failed',
    });
    const checked = validateSavingsPayment(payment, user);
    const chainTxid = payment.transaction && payment.transaction.txid;
    if (chainTxid && chainTxid !== txid) {
      throw new HttpError(400, 'txid_mismatch');
    }

    if (!(payment.status && payment.status.developer_completed)) {
      payment = await piApi(`/payments/${encodeURIComponent(paymentId)}/complete`, {
        method: 'POST',
        body: { txid },
        errorCode: 'pi_complete_failed',
      });
    }

    const sql = await getSql();
    await ensureSchema(sql);
    const userKind = checked.kind === 'tabungan_activation' ? 'activation' : 'topup';
    const kasKind = checked.kind === 'tabungan_activation' ? 'activation_fee' : 'topup_admin_fee';
    const note = checked.kind === 'tabungan_activation'
      ? 'Aktivasi rekening Tabungan KPCA'
      : 'Top-up saldo Tabungan KPCA';

    const rows = await sql`
      WITH pay AS (
        INSERT INTO kpca_savings_payments
          (payment_id, pi_uid, pi_username, kind, amount_stroops, status, txid)
        VALUES (${paymentId}, ${user.uid}, ${user.username}, ${checked.kind},
                ${checked.amountStroops}, 'completed', ${txid})
        ON CONFLICT (payment_id) DO UPDATE SET
          status = 'completed', txid = EXCLUDED.txid, updated_at = now()
          WHERE kpca_savings_payments.status <> 'completed'
            AND kpca_savings_payments.pi_uid = EXCLUDED.pi_uid
            AND kpca_savings_payments.kind = EXCLUDED.kind
            AND kpca_savings_payments.amount_stroops = EXCLUDED.amount_stroops
        RETURNING payment_id
      ),
      user_acct AS (
        INSERT INTO kpca_savings_accounts
          (pi_uid, pi_username, status, balance_stroops, activated_at)
        SELECT ${user.uid}, ${user.username}, 'active', ${checked.netStroops}, now()
        FROM pay
        ON CONFLICT (pi_uid) DO UPDATE SET
          pi_username = EXCLUDED.pi_username,
          status = 'active',
          balance_stroops = kpca_savings_accounts.balance_stroops + EXCLUDED.balance_stroops,
          activated_at = COALESCE(kpca_savings_accounts.activated_at, now()),
          updated_at = now()
        RETURNING pi_uid, pi_username, balance_stroops
      ),
      kas_acct AS (
        UPDATE kpca_savings_accounts
        SET balance_stroops = balance_stroops + ${checked.kasStroops}, updated_at = now()
        WHERE pi_uid = ${KAS_UID} AND EXISTS (SELECT 1 FROM pay)
        RETURNING pi_uid, pi_username, balance_stroops
      ),
      user_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           payment_id, txid, note)
        SELECT pi_uid, pi_username, ${userKind}, ${checked.netStroops},
               balance_stroops, ${paymentId}, ${txid}, ${note}
        FROM user_acct
        RETURNING id
      ),
      kas_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           payment_id, txid, note)
        SELECT pi_uid, pi_username, ${kasKind}, ${checked.kasStroops},
               balance_stroops, ${paymentId}, ${txid}, ${note}
        FROM kas_acct
        RETURNING id
      )
      SELECT
        (SELECT COUNT(*) FROM pay) AS credited,
        (SELECT balance_stroops FROM user_acct) AS balance_stroops`;

    const credited = Number(rows[0].credited) > 0;
    let balancePi;
    if (credited) {
      balancePi = stroopsToPi(rows[0].balance_stroops);
    } else {
      const accounts = await sql`
        SELECT balance_stroops FROM kpca_savings_accounts WHERE pi_uid = ${user.uid}`;
      balancePi = accounts.length ? stroopsToPi(accounts[0].balance_stroops) : 0;
    }
    return res.status(200).json({
      ok: true,
      kind: checked.kind,
      alreadyRecorded: !credited,
      balancePi,
    });
  } catch (error) {
    return sendError(res, error);
  }
}
