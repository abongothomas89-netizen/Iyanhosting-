require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const app = express();
app.use(express.json({ limit: '1mb' }));
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
app.use(cors({ origin: ALLOWED_ORIGIN }));

const stkLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: { error: 'Too many payment requests. Please wait a minute.' }
});

const PORT = process.env.PORT || 3000;
const MPESA_BASE = process.env.MPESA_BASE || 'https://apiss.vinniedigitalhub.co.ke';
const MPESA_API_KEY = process.env.MPESA_API_KEY || '';
const CALLBACK_URL = process.env.CALLBACK_URL || '';
const COIN_RATE = Number(process.env.COIN_RATE) || 100;
const MAX_AMOUNT = Number(process.env.MAX_AMOUNT) || 50000;
const payments = new Map();

function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const d = raw.replace(/\D/g, '');
  if (d.startsWith('254') && d.length === 12) return d;
  if (d.startsWith('0') && d.length === 10) return '254' + d.slice(1);
  if ((d.startsWith('7') || d.startsWith('1')) && d.length === 9) return '254' + d;
  return null;
}
function validateAmount(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return null;
  return Math.round(n);
}

app.post('/api/mpesa/stkpush', stkLimiter, async (req, res) => {
  try {
    const { phone, amount } = req.body || {};
    const normalizedPhone = normalizePhone(phone);
    const validAmount = validateAmount(amount);
    if (!normalizedPhone) return res.status(400).json({ error: 'Invalid phone. Use 2547XXXXXXXX or 07XXXXXXXX.' });
    if (!validAmount) return res.status(400).json({ error: `Invalid amount. Must be 1–${MAX_AMOUNT} KES.` });

    const accountReference = 'OTH' + Date.now().toString().slice(-8);
    const payload = { phone: normalizedPhone, amount: validAmount, accountReference };
    const headers = { 'Content-Type': 'application/json' };
    if (MPESA_API_KEY) headers['Authorization'] = `Bearer ${MPESA_API_KEY}`;

    const response = await axios.post(`${MPESA_BASE}/finance/mpesa/stkpush`, payload, { headers, timeout: 20000 });
    const data = response.data || {};
    const checkoutRequestID = data.CheckoutRequestID || data.checkoutRequestID || data.checkout_request_id || data.requestId || null;
    if (!checkoutRequestID) return res.status(502).json({ error: 'M-Pesa did not return a CheckoutRequestID', upstream: data });

    const coins = validAmount * COIN_RATE;
    payments.set(checkoutRequestID, { phone: normalizedPhone, amount: validAmount, coins, status: 'PENDING', mpesaReceipt: null, createdAt: Date.now() });
    return res.json({ ok: true, checkoutRequestID, message: 'STK Push sent. Enter your M-Pesa PIN on your phone.', coins });
  } catch (err) {
    console.error('STK Push error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'Failed to initiate STK Push', detail: err.response?.data || err.message });
  }
});

app.post('/api/mpesa/callback', (req, res) => {
  try {
    const body = req.body || {};
    const stk = body.Body?.stkCallback;
    const checkoutRequestID = stk?.CheckoutRequestID || body.CheckoutRequestID || body.checkoutRequestID || null;
    if (!checkoutRequestID || !payments.has(checkoutRequestID)) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Ignored unknown request' });
    }
    const record = payments.get(checkoutRequestID);
    const resultCode = stk?.ResultCode ?? body.ResultCode;
    const resultDesc = stk?.ResultDesc ?? body.ResultDesc;
    if (Number(resultCode) === 0) {
      let receipt = null;
      const items = stk?.CallbackMetadata?.Item || body.CallbackMetadata?.Item || [];
      for (const it of items) if (it.Name === 'MpesaReceiptNumber') receipt = it.Value;
      record.status = 'SUCCESS';
      record.mpesaReceipt = receipt || 'N/A';
    } else {
      record.status = 'FAILED';
      record.reason = resultDesc || 'Payment failed';
    }
    payments.set(checkoutRequestID, record);
    return res.json({ ResultCode: 0, ResultDesc: 'Success' });
  } catch (err) {
    console.error('Callback error:', err.message);
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }
});

app.get('/api/mpesa/status/:checkoutRequestID', (req, res) => {
  const record = payments.get(req.params.checkoutRequestID);
  if (!record) return res.status(404).json({ error: 'Unknown checkoutRequestID' });
  return res.json({ status: record.status, mpesaReceipt: record.mpesaReceipt, coins: record.coins, amount: record.amount, reason: record.reason || null });
});

app.get('/api/health', (req, res) => res.json({ ok: true, time: Date.now() }));
app.listen(PORT, () => {
  console.log(`OTHUOMA M-Pesa backend on http://localhost:${PORT}`);
  console.log(`Callback URL: ${CALLBACK_URL || '(not set — required for real payments)'}`);
});
