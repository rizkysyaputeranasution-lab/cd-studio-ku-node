const express = require('express');
const crypto = require('crypto');
const env = require('../config/env');
const { pool } = require('../config/db');
const { getSettings, settleTopupAsPaid } = require('../services/core');

const router = express.Router();

async function handleMidtransWebhook(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const payload = req.body;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
  }

  const settings = await getSettings();
  const serverKey = String(settings.midtrans_server_key || env.MIDTRANS_SERVER_KEY || '').trim();
  if (!serverKey) {
    return res.status(500).json({ ok: false, error: 'Midtrans Server Key belum dikonfigurasi' });
  }

  const orderId = String(payload.order_id || '').trim();
  const statusCode = String(payload.status_code || '').trim();
  const grossAmount = String(payload.gross_amount || '').trim();
  const signatureKey = String(payload.signature_key || '').trim().toLowerCase();
  const transactionId = String(payload.transaction_id || '').trim();
  const txStatus = String(payload.transaction_status || '').trim().toLowerCase();
  const fraudStatus = String(payload.fraud_status || '').trim().toLowerCase();

  if (!orderId || !statusCode || !grossAmount || !signatureKey) {
    return res.status(400).json({ ok: false, error: 'Missing required Midtrans notification fields' });
  }

  const expectedSig = crypto
    .createHash('sha512')
    .update(orderId + statusCode + grossAmount + serverKey)
    .digest('hex');

  const sigBuf = Buffer.from(signatureKey, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.status(401).json({ ok: false, error: 'Invalid signature_key' });
  }

  try {
    let [rows] = await pool.query('SELECT * FROM topups WHERE ref_code = ? LIMIT 1', [orderId]);
    let row = rows[0] || null;

    if (!row && transactionId) {
      const [rows2] = await pool.query('SELECT * FROM topups WHERE payment_id = ? LIMIT 1', [transactionId]);
      row = rows2[0] || null;
    }

    if (!row) {
      return res.status(404).json({ ok: false, error: 'Topup not found' });
    }

    const isPaid =
      txStatus === 'settlement' ||
      (txStatus === 'capture' && (fraudStatus === '' || fraudStatus === 'accept'));

    if (isPaid) {
      const expectedAmt = Number(row.pay_amount || row.requested_amount || 0);
      const paidAmt = Math.round(parseFloat(grossAmount));
      if (expectedAmt > 0 && Math.abs(paidAmt - expectedAmt) > 1) {
        return res.status(400).json({ ok: false, error: 'Gross amount mismatch' });
      }
      const settled = await settleTopupAsPaid(Number(row.id), 'Webhook Midtrans');
      return res.json({ ok: true, settled });
    }

    let mappedFail = null;
    if (txStatus === 'expire') mappedFail = 'expired';
    else if (txStatus === 'cancel') mappedFail = 'cancelled';
    else if (txStatus === 'deny' || txStatus === 'failure') mappedFail = 'cancelled';

    if (mappedFail && row.status === 'pending') {
      await pool.query("UPDATE topups SET status = ? WHERE id = ? AND status = 'pending'", [
        mappedFail,
        Number(row.id),
      ]);
      return res.json({ ok: true, status: mappedFail });
    }

    return res.json({ ok: true, status: txStatus || row.status });
  } catch (err) {
    console.error('[Midtrans Webhook Error]', err);
    return res.status(500).json({ ok: false, error: 'Internal server error' });
  }
}

router.all('/webhook/midtrans', handleMidtransWebhook);
router.all('/webhook_midtrans.php', handleMidtransWebhook);

module.exports = router;
