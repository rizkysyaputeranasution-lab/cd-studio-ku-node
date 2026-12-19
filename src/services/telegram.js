const { pool } = require('../config/db');

function normalizeTelegramBotToken(raw) {
  let token = String(raw || '').trim();
  if (/^bot([0-9]+:)/i.test(token)) {
    token = token.slice(3);
  }
  return token.trim();
}

async function recordTelegramNotifyStatus(statusText) {
  try {
    await pool.query(
      "INSERT INTO settings (setting_key, setting_value) VALUES ('tg_last_status', ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)",
      [String(statusText || '').trim().slice(0, 240)]
    );
  } catch {}
}

async function callTelegramBotApi(botToken, method, params = {}) {
  const token = normalizeTelegramBotToken(botToken);
  if (!token || !/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    return { ok: false, http_code: 0, error: 'Format Bot Token Telegram tidak valid (contoh: 123456789:AAH...).' };
  }

  const url = `https://api.telegram.org/bot${token}/${String(method).replace(/^\/+/, '')}`;
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) body.append(k, String(v));
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const decoded = await resp.json().catch(() => null);
    if (decoded && decoded.ok) {
      return { ok: true, http_code: resp.status, result: decoded.result ?? null };
    }
    let desc = decoded?.description || '';
    if (desc) {
      if (/chat not found/i.test(desc)) desc += ' (Pastikan admin sudah klik /start di bot atau masukkan bot ke grup).';
      else if (/unauthorized/i.test(desc)) desc += ' (Periksa kembali Bot Token dari @BotFather).';
      return { ok: false, http_code: resp.status, error: `Telegram: ${desc}` };
    }
    return { ok: false, http_code: resp.status, error: `Respons Telegram tidak valid (HTTP ${resp.status}).` };
  } catch (err) {
    return { ok: false, http_code: 0, error: err.message || 'Gagal menghubungi api.telegram.org.' };
  }
}

async function sendAdminTelegramNotification(messageHtml, settings) {
  const enabled = Number(settings.tg_notify_enabled || 0) === 1;
  if (!enabled) {
    return { ok: false, skipped: true, error: 'Notifikasi Telegram nonaktif.' };
  }

  const botToken = normalizeTelegramBotToken(settings.tg_bot_token || '');
  const rawChatId = String(settings.tg_admin_chat_id || '').trim();
  const nowStr = new Date().toLocaleString('id-ID');

  if (!botToken || !/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
    const msg = 'Bot Token Telegram belum diisi atau formatnya tidak valid.';
    await recordTelegramNotifyStatus(`Gagal (${nowStr}): ${msg}`);
    return { ok: false, error: msg };
  }

  const targets = new Map();
  for (const part of rawChatId.split(/[\s,;]+/)) {
    let cid = part.trim();
    if (!cid) continue;
    let threadId = null;
    if (cid.includes(':')) {
      const [c, t] = cid.split(':', 2);
      cid = c.trim();
      if (/^[0-9]+$/.test(t.trim())) threadId = parseInt(t.trim(), 10);
    }
    if (/^-?[0-9]{4,20}$/.test(cid) || /^@[A-Za-z0-9_]{5,}$/.test(cid)) {
      targets.set(`${cid}:${threadId ?? ''}`, { chat_id: cid, thread_id: threadId });
    }
  }

  if (targets.size === 0) {
    const msg = 'Chat ID Admin Telegram belum diisi atau tidak valid.';
    await recordTelegramNotifyStatus(`Gagal (${nowStr}): ${msg}`);
    return { ok: false, error: msg };
  }

  let sentCount = 0;
  let lastErr = '';
  let lastCode = 0;

  for (const t of targets.values()) {
    const payload = {
      chat_id: t.chat_id,
      text: messageHtml,
      parse_mode: 'HTML',
      disable_web_page_preview: 'true',
    };
    if (t.thread_id && t.thread_id > 0) payload.message_thread_id = t.thread_id;

    const res = await callTelegramBotApi(botToken, 'sendMessage', payload);
    lastCode = res.http_code || 0;
    if (res.ok) sentCount++;
    else lastErr = res.error || 'Gagal mengirim ke Telegram.';
  }

  if (sentCount > 0) {
    await recordTelegramNotifyStatus(`Terkirim ke ${sentCount} tujuan (${nowStr})`);
    return { ok: true, sent: sentCount, total: targets.size, http_code: lastCode };
  }
  await recordTelegramNotifyStatus(`Gagal (${nowStr}): ${lastErr}`);
  return { ok: false, error: lastErr, http_code: lastCode };
}

const escHtml = (s) =>
  String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

async function notifyAdminTopupSuccess(topup, user, settleInfo, settings, sourceNote = 'Pembayaran Online') {
  try {
    if (Number(settings.tg_notify_enabled || 0) !== 1) return;
    const orderType = settleInfo.order_type || topup.order_type || 'credits';
    const isPro = orderType === 'pro_upgrade';
    const amount = Number(topup.pay_amount || topup.requested_amount || 0);
    const amountFmt = 'Rp ' + amount.toLocaleString('id-ID');
    const credits = Number(settleInfo.credits ?? topup.credits ?? 0);
    const newBal = Number(settleInfo.new_balance ?? 0);
    const pmRaw = String(topup.payment_method || '').toLowerCase();
    const pmLabel = pmRaw === 'shopeepay_qris' ? 'QRIS Instan' : 'GoPay / OVO';

    let pkgName = String(topup.package_name || '').trim();
    if (!pkgName && topup.promo_id) {
      const [rows] = await pool.query('SELECT name FROM promos WHERE id = ? LIMIT 1', [topup.promo_id]);
      pkgName = String(rows[0]?.name || '').trim();
    }

    const header = isPro ? '✅ <b>UPGRADE MEMBER PRO BERHASIL</b>' : '✅ <b>TOP-UP KREDIT BERHASIL</b>';
    const jenis = isPro ? 'Upgrade Member PRO (30 Hari)' : (pkgName ? escHtml(pkgName) : `Top-Up ${credits} Credit`);

    const lines = [
      header,
      'Platform: <b>STUDIO-KU</b>',
      '',
      `• Member: <b>${escHtml(user.name || 'Member')}</b> (${escHtml(user.email || '-')})`,
      `• Jenis: ${jenis}`,
      `• Metode: ${pmLabel}`,
      `• Nominal: <b>${amountFmt}</b>`,
      `• Kredit Masuk: <b>+${credits} Credit</b>`,
      `• Saldo Akhir: <b>${newBal} Credit</b>`,
      `• Ref: <code>${escHtml(topup.ref_code || '#' + topup.id)}</code>`,
      `• Sumber: ${escHtml(sourceNote)}`,
      `• Waktu: ${new Date().toLocaleString('id-ID')}`,
    ];
    if (isPro && settleInfo.pro_expires_at) {
      lines.push(`• PRO Aktif Hingga: ${escHtml(settleInfo.pro_expires_at)}`);
    }

    await sendAdminTelegramNotification(lines.join('\n'), settings);
  } catch (err) {
    console.error('[STUDIO-KU Telegram Notify]', err.message);
  }
}

module.exports = {
  normalizeTelegramBotToken,
  callTelegramBotApi,
  sendAdminTelegramNotification,
  notifyAdminTopupSuccess,
};
