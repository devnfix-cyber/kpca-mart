export default function handler(req, res) {
  const key = process.env.VALIDATION_KEY;
  if (!key) return res.status(500).send('validation_key_not_configured');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.status(200).send(key);
}
