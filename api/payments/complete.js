// KPCA Mart: complete a Pi User-to-App payment on the Pi Platform API.
// The API key lives only in the Vercel environment variable PI_API_KEY.
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  const apiKey = process.env.PI_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'pi_api_key_not_configured' });
  const paymentId = req.body && req.body.paymentId;
  const txid = req.body && req.body.txid;
  if (!paymentId || typeof paymentId !== 'string') return res.status(400).json({ error: 'payment_id_required' });
  if (!txid || typeof txid !== 'string') return res.status(400).json({ error: 'txid_required' });
  try {
    const r = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`, {
      method: 'POST',
      headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ txid }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: 'pi_complete_failed', detail: data });
    return res.status(200).json({ ok: true, payment: data });
  } catch (e) {
    return res.status(502).json({ error: 'pi_platform_unreachable' });
  }
};
