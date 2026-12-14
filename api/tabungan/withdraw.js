// POST /api/tabungan/withdraw { amountPi, clientKey }
// Requests a withdrawal back to the member's Pi Wallet, without any fee.
// The amount moves from the member balance to a hold account immediately,
// so the same Pi cannot be spent twice while the payout is in flight.
// clientKey is a UUID the frontend generates per attempt; retrying with the
// same key returns the same withdrawal instead of creating a second one.
// Payout itself is resolved by an admin through withdraw-admin.js until the
// App-to-User signing decision is made (it needs the App Wallet seed in the
// backend environment, which must never travel through chat).
import { randomUUID } from 'node:crypto';
import {
  verifyPiUser,
  getSql,
  ensureSchema,
  sendError,
  piToStroops,
  stroopsToPi,
  HOLD_UID,
  HttpError,
} from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const clientKey = String((req.body && req.body.clientKey) || '').trim();
    if (!clientKey || clientKey.length > 128) {
      throw new HttpError(400, 'client_key_required');
    }
    const amountStroops = piToStroops(req.body && req.body.amountPi);
    const user = await verifyPiUser(req);
    const sql = await getSql();
    await ensureSchema(sql);
    const withdrawalId = randomUUID();

    const rows = await sql`
      WITH wd AS (
        INSERT INTO kpca_savings_withdrawals
          (id, pi_uid, pi_username, client_key, amount_stroops, status)
        SELECT ${withdrawalId}, ${user.uid}, ${user.username}, ${clientKey},
               ${amountStroops}, 'pending'
        WHERE EXISTS (
          SELECT 1 FROM kpca_savings_accounts
          WHERE pi_uid = ${user.uid} AND status = 'active'
            AND balance_stroops >= ${amountStroops}
        )
        ON CONFLICT (pi_uid, client_key) DO NOTHING
        RETURNING id
      ),
      debit AS (
        UPDATE kpca_savings_accounts
        SET balance_stroops = balance_stroops - ${amountStroops}, updated_at = now()
        WHERE pi_uid = ${user.uid}
          AND status = 'active'
          AND balance_stroops >= ${amountStroops}
          AND EXISTS (SELECT 1 FROM wd)
        RETURNING pi_uid, pi_username, balance_stroops
      ),
      hold_acct AS (
        UPDATE kpca_savings_accounts
        SET balance_stroops = balance_stroops + ${amountStroops}, updated_at = now()
        WHERE pi_uid = ${HOLD_UID} AND EXISTS (SELECT 1 FROM debit)
        RETURNING pi_uid, pi_username, balance_stroops
      ),
      user_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           withdrawal_id, note)
        SELECT pi_uid, pi_username, 'withdrawal_hold', ${-amountStroops},
               balance_stroops, ${withdrawalId}, 'Penarikan saldo Tabungan diajukan'
        FROM debit
        RETURNING id
      ),
      hold_led AS (
        INSERT INTO kpca_savings_ledger
          (pi_uid, pi_username, kind, delta_stroops, balance_after_stroops,
           withdrawal_id, note)
        SELECT pi_uid, pi_username, 'withdrawal_hold_in', ${amountStroops},
               balance_stroops, ${withdrawalId}, 'Dana penarikan ditahan menunggu payout'
        FROM hold_acct
        RETURNING id
      )
      SELECT
        (SELECT COUNT(*) FROM wd) AS inserted,
        (SELECT balance_stroops FROM debit) AS balance_stroops`;

    const inserted = Number(rows[0].inserted) > 0;
    const debited = rows[0].balance_stroops !== null && rows[0].balance_stroops !== undefined;

    if (inserted && !debited) {
      // Lost a race against another debit between the balance check and the
      // update. Close the withdrawal so no hold is left dangling.
      await sql`
        UPDATE kpca_savings_withdrawals
        SET status = 'failed_insufficient', resolved_at = now()
        WHERE id = ${withdrawalId} AND status = 'pending'`;
      throw new HttpError(402, 'insufficient_balance');
    }
    if (!inserted) {
      const existing = await sql`
        SELECT id, amount_stroops, status FROM kpca_savings_withdrawals
        WHERE pi_uid = ${user.uid} AND client_key = ${clientKey}`;
      if (existing.length) {
        return res.status(200).json({
          ok: true,
          alreadyRecorded: true,
          withdrawal: {
            id: existing[0].id,
            amountPi: stroopsToPi(existing[0].amount_stroops),
            status: existing[0].status,
          },
        });
      }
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
      withdrawal: {
        id: withdrawalId,
        amountPi: stroopsToPi(amountStroops),
        status: 'pending',
      },
      balancePi: stroopsToPi(rows[0].balance_stroops),
    });
  } catch (error) {
    return sendError(res, error);
  }
}
