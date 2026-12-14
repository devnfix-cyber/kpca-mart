// GET /api/tabungan/account
// Returns the signed-in member's Tabungan KPCA account and recent ledger
// entries. Identity comes from the verified Pi access token only.
import {
  verifyPiUser,
  getSql,
  ensureSchema,
  sendError,
  accountView,
  stroopsToPi,
} from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const user = await verifyPiUser(req);
    const sql = await getSql();
    await ensureSchema(sql);
    const accounts = await sql`
      SELECT * FROM kpca_savings_accounts WHERE pi_uid = ${user.uid}`;
    const entries = await sql`
      SELECT kind, delta_stroops, balance_after_stroops, order_number,
             withdrawal_id, txid, note, created_at
      FROM kpca_savings_ledger
      WHERE pi_uid = ${user.uid}
      ORDER BY id DESC
      LIMIT 50`;
    const withdrawals = await sql`
      SELECT id, amount_stroops, status, txid, created_at, resolved_at
      FROM kpca_savings_withdrawals
      WHERE pi_uid = ${user.uid}
      ORDER BY created_at DESC
      LIMIT 20`;
    return res.status(200).json({
      ok: true,
      account: accountView(accounts[0], user.username),
      ledger: entries.map((row) => ({
        kind: row.kind,
        deltaPi: stroopsToPi(row.delta_stroops),
        balanceAfterPi: stroopsToPi(row.balance_after_stroops),
        orderNumber: row.order_number,
        withdrawalId: row.withdrawal_id,
        txid: row.txid,
        note: row.note,
        createdAt: row.created_at,
      })),
      withdrawals: withdrawals.map((row) => ({
        id: row.id,
        amountPi: stroopsToPi(row.amount_stroops),
        status: row.status,
        txid: row.txid,
        createdAt: row.created_at,
        resolvedAt: row.resolved_at,
      })),
    });
  } catch (error) {
    return sendError(res, error);
  }
}
