const ADMIN_USERNAMES = ['aynrw', 'ramanerayi'];

function cleanUsername(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

async function getSql() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) return null;
  const { neon } = await import('@neondatabase/serverless');
  return neon(url);
}

async function ensureTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS kpca_orders (
      order_number TEXT PRIMARY KEY,
      pi_username TEXT,
      recipient_name TEXT,
      phone TEXT,
      address TEXT,
      delivery_method TEXT,
      courier TEXT,
      items JSONB,
      total_idr NUMERIC,
      total_pi NUMERIC,
      pi_rate NUMERIC,
      payment_id TEXT,
      txid TEXT,
      status TEXT NOT NULL DEFAULT 'paid',
      paid_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
}

function rowToOrder(row) {
  if (!row) return null;
  return {
    orderNumber: row.order_number,
    piUsername: row.pi_username,
    recipientName: row.recipient_name,
    phone: row.phone,
    address: row.address,
    deliveryMethod: row.delivery_method,
    courier: row.courier,
    items: row.items,
    totalIdr: row.total_idr === null ? null : Number(row.total_idr),
    totalPi: row.total_pi === null ? null : Number(row.total_pi),
    piRate: row.pi_rate === null ? null : Number(row.pi_rate),
    paymentId: row.payment_id,
    txid: row.txid,
    status: row.status,
    paidAt: row.paid_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export default async function handler(req, res) {
  const sql = await getSql();
  if (!sql) {
    return res.status(500).json({ error: 'database_not_configured' });
  }
  try {
    await ensureTable(sql);
    if (req.method === 'POST') {
      const body = req.body || {};
      const orderNumber = String(body.orderNumber || '').trim();
      if (!orderNumber) {
        return res.status(400).json({ error: 'order_number_required' });
      }
      const rows = await sql`
        INSERT INTO kpca_orders (
          order_number, pi_username, recipient_name, phone, address,
          delivery_method, courier, items, total_idr, total_pi, pi_rate,
          payment_id, txid, status, paid_at, updated_at
        ) VALUES (
          ${orderNumber},
          ${cleanUsername(body.piUsername) || null},
          ${body.recipientName || null},
          ${body.phone || null},
          ${body.address || null},
          ${body.deliveryMethod || null},
          ${body.courier || null},
          ${JSON.stringify(body.items || [])}::jsonb,
          ${body.totalIdr ?? null},
          ${body.totalPi ?? null},
          ${body.piRate ?? null},
          ${body.paymentId || null},
          ${body.txid || null},
          ${body.status || 'paid'},
          ${body.paidAt || null},
          now()
        )
        ON CONFLICT (order_number) DO UPDATE SET
          pi_username = COALESCE(EXCLUDED.pi_username, kpca_orders.pi_username),
          recipient_name = COALESCE(EXCLUDED.recipient_name, kpca_orders.recipient_name),
          phone = COALESCE(EXCLUDED.phone, kpca_orders.phone),
          address = COALESCE(EXCLUDED.address, kpca_orders.address),
          delivery_method = COALESCE(EXCLUDED.delivery_method, kpca_orders.delivery_method),
          courier = COALESCE(EXCLUDED.courier, kpca_orders.courier),
          items = EXCLUDED.items,
          total_idr = COALESCE(EXCLUDED.total_idr, kpca_orders.total_idr),
          total_pi = COALESCE(EXCLUDED.total_pi, kpca_orders.total_pi),
          pi_rate = COALESCE(EXCLUDED.pi_rate, kpca_orders.pi_rate),
          payment_id = COALESCE(EXCLUDED.payment_id, kpca_orders.payment_id),
          txid = COALESCE(EXCLUDED.txid, kpca_orders.txid),
          paid_at = COALESCE(EXCLUDED.paid_at, kpca_orders.paid_at),
          updated_at = now()
        RETURNING *`;
      return res.status(200).json({ ok: true, order: rowToOrder(rows[0]) });
    }
    if (req.method === 'GET') {
      const orderNumber = String(req.query.orderNumber || '').trim();
      const admin = cleanUsername(req.query.admin);
      if (orderNumber) {
        const rows = await sql`SELECT * FROM kpca_orders WHERE order_number = ${orderNumber}`;
        if (!rows.length) return res.status(404).json({ error: 'order_not_found' });
        return res.status(200).json({ ok: true, order: rowToOrder(rows[0]) });
      }
      if (!ADMIN_USERNAMES.includes(admin)) {
        return res.status(403).json({ error: 'admin_only' });
      }
      const rows = await sql`SELECT * FROM kpca_orders ORDER BY created_at DESC LIMIT 100`;
      return res.status(200).json({ ok: true, orders: rows.map(rowToOrder) });
    }
    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (error) {
    return res.status(500).json({ error: 'orders_failed', detail: String(error && error.message || error) });
  }
}
