const ADMIN_USERNAMES = ['aynrw', 'ramanerayi'];
const STATUS_MAP = { paid: 'paid', dibayar: 'paid', packing: 'packing', dikemas: 'packing', shipped: 'shipped', dikirim: 'shipped', ready: 'ready', 'siap diambil': 'ready', siap_diambil: 'ready', completed: 'completed', selesai: 'completed' };

function cleanUsername(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'method_not_allowed' });
  }
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) {
    return res.status(500).json({ error: 'database_not_configured' });
  }
  const body = req.body || {};
  const admin = cleanUsername(body.adminUsername || body.admin);
  if (!ADMIN_USERNAMES.includes(admin)) {
    return res.status(403).json({ error: 'admin_only' });
  }
  const orderNumber = String(body.orderNumber || '').trim();
  const status = STATUS_MAP[String(body.status || '').trim().toLowerCase()];
  if (!orderNumber || !status) {
    return res.status(400).json({ error: 'invalid_order_or_status' });
  }
  try {
    const { neon } = await import('@neondatabase/serverless');
    const sql = neon(url);
    const rows = await sql`
      UPDATE kpca_orders
      SET status = ${status}, updated_at = now()
      WHERE order_number = ${orderNumber}
      RETURNING *`;
    if (!rows.length) return res.status(404).json({ error: 'order_not_found' });
    const row = rows[0];
    return res.status(200).json({
      ok: true,
      order: {
        orderNumber: row.order_number,
        status: row.status,
        updatedAt: row.updated_at
      }
    });
  } catch (error) {
    return res.status(500).json({ error: 'status_update_failed', detail: String(error && error.message || error) });
  }
}
