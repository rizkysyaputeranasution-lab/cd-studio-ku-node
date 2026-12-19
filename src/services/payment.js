const crypto = require('crypto');
const env = require('../config/env');
const { pool } = require('../config/db');
const { fetchWithTimeout } = require('./workflow');

const getMidtransServerKey = (st) => String(st.midtrans_server_key || env.MIDTRANS_SERVER_KEY || '').trim();
const getMidtransClientKey = (st) => String(st.midtrans_client_key || env.MIDTRANS_CLIENT_KEY || '').trim();
const getMidtransMode = (st) =>
  String(st.midtrans_mode || env.MIDTRANS_MODE || 'sandbox').trim().toLowerCase() === 'production'
    ? 'production'
    : 'sandbox';

const isMidtransReady = (st) => Number(st.midtrans_enabled || 0) === 1 && Boolean(getMidtransServerKey(st));

function getMidtransPublicConfig(st) {
  const isProd = getMidtransMode(st) === 'production';
  return {
    mode: isProd ? 'production' : 'sandbox',
    client_key: getMidtransClientKey(st),
    snap_js_url: isProd ? 'https://app.midtrans.com/snap/snap.js' : 'https://app.sandbox.midtrans.com/snap/snap.js',
  };
}

async function createMidtransSnapTransaction(st, orderId, amount, itemName, user, finishUrl) {
  const serverKey = getMidtransServerKey(st);
  if (!serverKey) return { ok: false, error: 'Midtrans Server Key belum dikonfigurasi oleh admin.' };

  const snapBase = getMidtransMode(st) === 'production' ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com';
  const payload = {
    transaction_details: { order_id: orderId, gross_amount: amount },
    item_details: [{ id: orderId.slice(0, 50), price: amount, quantity: 1, name: String(itemName || 'STUDIO-KU Order').slice(0, 50) }],
    enabled_payments: ['gopay', 'ovo'],
    gopay: { enable_callback: true, callback_url: finishUrl },
    callbacks: { finish: finishUrl },
    expiry: { unit: 'minutes', duration: 60 },
  };
  if (user?.email || user?.name) {
    payload.customer_details = {
      first_name: String(user.name || 'Member').trim().slice(0, 50),
      email: String(user.email || '').trim().slice(0, 100),
    };
  }

  const auth = Buffer.from(`${serverKey}:`).toString('base64');
  const res = await fetchWithTimeout(
    `${snapBase}/snap/v1/transactions`,
    {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    30000
  );

  let data = null;
  try { data = JSON.parse(res.body); } catch {}
  if (!res.ok || !data?.token) {
    const errMsg = Array.isArray(data?.error_messages)
      ? data.error_messages.join('; ')
      : data?.status_message || res.error || 'Midtrans tidak merespons';
    return { ok: false, error: errMsg };
  }

  let redirUrl = String(data.redirect_url || '').trim();
  if (redirUrl && !redirUrl.includes('gopayMode=')) {
    redirUrl += (redirUrl.includes('?') ? '&' : '?') + 'gopayMode=deeplink';
  }
  return { ok: true, snap_token: String(data.token).trim(), redirect_url: redirUrl };
}

async function checkMidtransTransactionStatus(st, orderId) {
  const serverKey = getMidtransServerKey(st);
  if (!serverKey || !orderId) return { ok: false, status: 'pending' };

  const apiBase = getMidtransMode(st) === 'production' ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
  const auth = Buffer.from(`${serverKey}:`).toString('base64');
  const res = await fetchWithTimeout(
    `${apiBase}/v2/${encodeURIComponent(orderId)}/status`,
    { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' } },
    20000
  );
  let data = null;
  try { data = JSON.parse(res.body); } catch {}
  if (!res.ok || !data) return { ok: false, status: 'pending' };

  const txStatus = String(data.transaction_status || '').toLowerCase();
  const fraudStatus = String(data.fraud_status || '').toLowerCase();

  if (txStatus === 'settlement' || (txStatus === 'capture' && (!fraudStatus || fraudStatus === 'accept'))) {
    return { ok: true, status: 'paid', raw_status: txStatus };
  }
  if (txStatus === 'expire') return { ok: true, status: 'expired', raw_status: txStatus };
  if (txStatus === 'cancel') return { ok: true, status: 'cancelled', raw_status: txStatus };
  if (txStatus === 'deny' || txStatus === 'failure') return { ok: true, status: 'failed', raw_status: txStatus };
  return { ok: true, status: 'pending', raw_status: txStatus };
}

function getShopeePayBaseUrl(st) {
  const v = String(st.shopeepay_base_url || env.SHOPEEPAY_BASE_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/\s]+/i.test(v) ? v : '';
}
const getShopeePayApiKey = (st) => String(st.shopeepay_api_key || env.SHOPEEPAY_API_KEY || '').trim();
const getShopeePayToken = (st) => String(st.shopeepay_token || env.SHOPEEPAY_TOKEN || '').trim();
const isShopeePayReady = (st) =>
  Number(st.shopeepay_enabled || 0) === 1 && Boolean(getShopeePayBaseUrl(st)) && Boolean(getShopeePayApiKey(st));

async function allocateUniqueShopeePayAmount(baseAmount) {
  const used = new Set();
  try {
    const [rows] = await pool.query(
      "SELECT pay_amount FROM topups WHERE payment_method = 'shopeepay_qris' AND status = 'pending' AND created_at >= NOW() - INTERVAL 20 MINUTE"
    );
    rows.forEach((r) => used.add(Number(r.pay_amount)));
  } catch {}

  const candidates = Array.from({ length: 99 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  for (const s of candidates) {
    if (!used.has(baseAmount + s)) return baseAmount + s;
  }
  for (let s = 101; s <= 299; s++) {
    if (!used.has(baseAmount + s)) return baseAmount + s;
  }
  return baseAmount + crypto.randomInt(1, 100);
}

async function callShopeePayGateway(st, method, endpoint, payload = null, timeoutMs = 20000, withAuth = true) {
  const baseUrl = getShopeePayBaseUrl(st);
  if (!baseUrl) return { ok: false, code: 0, error: 'Base URL Gateway QRIS ShopeePay belum dikonfigurasi.' };

  const headers = { Accept: 'application/json' };
  if (withAuth) {
    const apiKey = getShopeePayApiKey(st);
    if (!apiKey) return { ok: false, code: 0, error: 'API Key (X-API-Key) QRIS ShopeePay belum dikonfigurasi.' };
    headers['X-API-Key'] = apiKey;
    const spToken = getShopeePayToken(st);
    if (spToken) headers['X-Shopee-Token'] = spToken;
  }

  let body;
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }

  const url = `${baseUrl}/${String(endpoint).replace(/^\/+/, '')}`;
  const res = await fetchWithTimeout(url, { method, headers, body }, timeoutMs);
  if (!res.ok && res.code === 0) {
    return { ok: false, code: 0, error: res.error || 'Gagal menghubungi layanan pembayaran QRIS.' };
  }

  let json = null;
  try { json = JSON.parse(res.body); } catch {}
  if (!json || typeof json !== 'object') {
    return { ok: false, code: res.code, error: `Respons layanan pembayaran QRIS tidak valid (HTTP ${res.code}).` };
  }
  if (!res.ok || json.success === false) {
    return { ok: false, code: res.code, error: json.message || json.error || `HTTP ${res.code}`, json };
  }
  return { ok: true, code: res.code, json };
}

async function createShopeePayQrisTransaction(st, uniqueAmount) {
  const res = await callShopeePayGateway(st, 'POST', '/create-qris', { amount: uniqueAmount }, 20000, true);
  if (!res.ok) return { ok: false, error: res.error || 'Gagal membuat tagihan QRIS.' };

  const d = res.json?.data && typeof res.json.data === 'object' ? res.json.data : res.json;
  let qrisUrl = String(d.qris_url || d.qr_url || '').trim();
  if (qrisUrl && !/^https?:\/\//i.test(qrisUrl)) {
    qrisUrl = `${getShopeePayBaseUrl(st)}/${qrisUrl.replace(/^\/+/, '')}`;
  }
  if (!qrisUrl) return { ok: false, error: 'Layanan pembayaran tidak mengembalikan kode QRIS.' };

  return {
    ok: true,
    qris_url: qrisUrl,
    pay_amount: Number(d.amount) > 0 ? Number(d.amount) : uniqueAmount,
    expires_at: String(d.expires_at || '').trim(),
    expires_in: String(d.expires_in || '15 menit').trim(),
  };
}

function parseAmountInt(raw) {
  if (typeof raw === 'number') return Math.round(raw);
  const s = String(raw || '').trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  const digits = s.replace(/[^0-9]/g, '');
  return digits ? parseInt(digits, 10) : 0;
}

async function checkShopeePayQrisPayment(st, payAmount, startTime) {
  let primaryErr = '';
  const res = await callShopeePayGateway(st, 'POST', '/check-payment', { amount: payAmount, startTime }, 15000, true);
  if (res.ok) {
    const paid = Boolean(res.json?.paid || res.json?.data?.paid);
    const trx = res.json?.transaction || res.json?.data?.transaction || null;
    if (paid) return { ok: true, paid: true, transaction: trx, source: 'check-payment' };
  } else {
    primaryErr = res.error || 'Gagal memeriksa status pembayaran.';
  }

  const txRes = await callShopeePayGateway(st, 'GET', '/transactions', null, 15000, true);
  if (txRes.ok) {
    const list = txRes.json?.data?.transactions || txRes.json?.transactions || (Array.isArray(txRes.json?.data) ? txRes.json.data : []);
    for (const tx of list) {
      if (!tx || typeof tx !== 'object') continue;
      if (parseAmountInt(tx.amount ?? tx.nominal ?? 0) !== payAmount) continue;
      const status = String(tx.status || 'success').trim().toLowerCase();
      if (status && !['success', 'paid', 'berhasil', 'completed', 'settled', 'lunas'].includes(status)) continue;

      const tStr = String(tx.time || tx.created_at || tx.timestamp || '').trim();
      if (tStr) {
        const ts = /^\d+$/.test(tStr)
          ? (tStr.length > 10 ? Math.floor(Number(tStr) / 1000) : Number(tStr))
          : Math.floor(new Date(tStr).getTime() / 1000);
        if (ts > 0 && Math.abs(Math.floor(Date.now() / 1000) - ts) > 36 * 3600) continue;
      }

      const trxId = String(tx.transactionId || tx.transaction_id || tx.id || tx.reference_id || '').trim() ||
        `sp_${payAmount}_${tStr.replace(/[^0-9]/g, '') || Date.now()}`;
      return { ok: true, paid: true, transaction: { ...tx, transactionId: trxId }, source: 'transactions' };
    }
    return { ok: true, paid: false, transaction: null };
  }

  return { ok: false, paid: false, error: primaryErr || txRes.error || 'Gagal menghubungi layanan pembayaran QRIS.' };
}

async function testShopeePayGateway(st) {
  const health = await callShopeePayGateway(st, 'GET', '/api/health', null, 12000, false);
  if (!health.ok) return { ok: false, error: `Health check gagal: ${health.error || 'Gateway tidak dapat dijangkau.'}` };

  const token = await callShopeePayGateway(st, 'GET', '/token-status', null, 15000, true);
  if (!token.ok) return { ok: false, error: `Server online, tetapi cek token gagal: ${token.error}` };

  const td = token.json?.data && typeof token.json.data === 'object' ? token.json.data : token.json;
  const status = String(td.token_status || 'valid').toLowerCase();
  const msg = String(td.message || 'Token aktif');
  if (status && !['valid', 'ok', 'active'].includes(status)) {
    return { ok: false, error: `Status Token ShopeePay: ${status} (${msg})` };
  }
  return { ok: true, token_status: status || 'valid', message: `Gateway QRIS ShopeePay aktif & token valid (${msg}).` };
}

module.exports = {
  isMidtransReady,
  getMidtransPublicConfig,
  createMidtransSnapTransaction,
  checkMidtransTransactionStatus,
  isShopeePayReady,
  allocateUniqueShopeePayAmount,
  createShopeePayQrisTransaction,
  checkShopeePayQrisPayment,
  testShopeePayGateway,
};
