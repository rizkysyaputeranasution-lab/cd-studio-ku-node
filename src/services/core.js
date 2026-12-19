const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const env = require('../config/env');
const { pool } = require('../config/db');
const { notifyAdminTopupSuccess } = require('./telegram');

const isValidUsername = (username) => /^[a-zA-Z0-9._-]{3,30}$/.test(String(username || ''));

function toMysqlDateTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function getSettings() {
  const defaults = {
    price_per_credit: '1500',
    promo_active: '0',
    promo_price_per_credit: '1200',
    promo_label: 'Promo Spesial',
    rate_480: '1',
    rate_720: '2',
    rate_1080: '4',
    min_topup_credits: '10',
    signup_free_credits: '3',
    advanced_mode_fee: '0',
    pro_monthly_price: '100000',
    pro_bonus_credits: '15',
    missions_enabled: '1',
    basic_min_topup_credits: '100',
    free_max_duration: '5',
    basic_max_duration: '20',
    pro_max_duration: '30',
    enable_generate_global: '1',
    enable_mode_video: '1',
    enable_mode_image: '1',
    enable_res_480: '1',
    enable_res_720: '1',
    enable_res_1080: '1',
    enable_multi_ref: '1',
    enable_noise_seed: '1',
    enable_advanced_features: '1',
    enable_public_share: '1',
    auto_free_memory: '1',
    referral_bonus_percent: '10',
    midtrans_enabled: env.MIDTRANS_ENABLED ? '1' : '0',
    midtrans_mode: env.MIDTRANS_MODE,
    midtrans_server_key: env.MIDTRANS_SERVER_KEY,
    midtrans_client_key: env.MIDTRANS_CLIENT_KEY,
    shopeepay_enabled: env.SHOPEEPAY_ENABLED ? '1' : '0',
    shopeepay_base_url: env.SHOPEEPAY_BASE_URL,
    shopeepay_api_key: env.SHOPEEPAY_API_KEY,
    shopeepay_token: env.SHOPEEPAY_TOKEN,
    tg_notify_enabled: '0',
    tg_bot_token: '',
    tg_admin_chat_id: '',
    enable_google_auth: '1',
    google_client_id: env.GOOGLE_CLIENT_ID,
    google_client_secret: env.GOOGLE_CLIENT_SECRET,
    google_redirect_uri: env.GOOGLE_REDIRECT_URI,
    gdrive_enabled: '0',
    gdrive_folder_id: '',
    gdrive_client_id: '',
    gdrive_client_secret: '',
    gdrive_refresh_token: '',
    gdrive_delete_local: '0',
    gdrive_account_email: '',
    ads_enabled: '0',
    ads_popup_enabled: '1',
    ads_popup_title: 'Sponsor / Promo Spesial',
    ads_popup_image: '',
    ads_popup_html: '',
    ads_popup_url: '',
    ads_popup_delay_sec: '5',
    ads_popup_cooldown_min: '15',
    ads_redirect_enabled: '0',
    ads_redirect_url: '',
    ads_redirect_trigger: 'click',
    ads_redirect_cooldown_min: '10',
    ads_banner_top_enabled: '0',
    ads_banner_top_html: '',
    ads_banner_bottom_enabled: '0',
    ads_banner_bottom_html: '',
    ads_custom_script_enabled: '0',
    ads_custom_script_code: '',
  };

  try {
    const [rows] = await pool.query('SELECT setting_key, setting_value FROM settings');
    const keepEnvIfEmpty = new Set([
      'midtrans_server_key',
      'midtrans_client_key',
      'shopeepay_base_url',
      'shopeepay_api_key',
      'shopeepay_token',
    ]);
    for (const row of rows) {
      const k = String(row.setting_key);
      const v = String(row.setting_value ?? '');
      if (keepEnvIfEmpty.has(k) && v === '') continue;
      defaults[k] = v;
    }
  } catch {}
  return defaults;
}

function getEffectivePricePerCredit(settings) {
  const base = Math.max(100, parseInt(settings.price_per_credit || '1500', 10));
  const promo = Number(settings.promo_active || 0) === 1;
  const pVal = parseInt(settings.promo_price_per_credit || '0', 10);
  if (promo && pVal > 0 && pVal < base) return pVal;
  return base;
}

function calculateGenerateCredits(resolution, duration, settings) {
  const sec = Math.max(1, Math.ceil(Number(duration || 1)));
  const rateMap = {
    480: Math.max(0, parseInt(settings.rate_480 || '1', 10)),
    720: Math.max(0, parseInt(settings.rate_720 || '2', 10)),
    1080: Math.max(0, parseInt(settings.rate_1080 || '4', 10)),
  };
  const rate = rateMap[String(resolution)] ?? rateMap['480'];
  return rate * sec;
}

function computePromoPackagePricing(promo) {
  const credits = Math.max(1, parseInt(promo.credits || 1, 10));
  const bonusCredits = Math.max(0, parseInt(promo.bonus_credits || 0, 10));
  const totalCredits = Math.max(1, credits + bonusCredits);
  const origPrice = Math.max(1000, parseInt(promo.price_idr || 1000, 10));
  const rawDiscPct = Math.max(0, Math.min(90, parseInt(promo.discount_percent || 0, 10)));
  const discQuota = Math.max(0, parseInt(promo.discount_quota || 0, 10));
  const discUsed = Math.max(0, parseInt(promo.discount_used || 0, 10));
  const discExhaust = rawDiscPct > 0 && discQuota > 0 && discUsed >= discQuota;
  const discRem = discQuota > 0 ? Math.max(0, discQuota - discUsed) : null;
  const effDiscPct = rawDiscPct > 0 && !discExhaust ? rawDiscPct : 0;
  const finalPrice = effDiscPct > 0 ? Math.max(1000, Math.round((origPrice * (100 - effDiscPct)) / 100)) : origPrice;

  return {
    id: Number(promo.id || 0),
    name: String(promo.name || ''),
    credits,
    bonus_credits: bonusCredits,
    total_credits: totalCredits,
    price_idr: origPrice,
    original_price_idr: origPrice,
    configured_discount_percent: rawDiscPct,
    discount_percent: effDiscPct,
    discount_quota: discQuota,
    discount_used: discUsed,
    discount_remaining: discRem,
    discount_exhausted: discExhaust,
    promo_label: String(promo.promo_label || '').trim(),
    final_price_idr: finalPrice,
    savings_idr: Math.max(0, origPrice - finalPrice),
    price_per_credit: Math.round(finalPrice / totalCredits),
    original_price_per_credit: Math.round(origPrice / totalCredits),
    badge: String(promo.badge || ''),
    is_active: Number(promo.is_active ?? 1),
    sort_order: Number(promo.sort_order ?? 0),
  };
}

function isUserPro(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if ((user.plan_type || 'free') !== 'pro') return false;
  if (!user.pro_expires_at) return true;
  return new Date(user.pro_expires_at).getTime() > Date.now();
}

async function getUserPaidTopupCredits(userId) {
  try {
    const [rows] = await pool.query(
      "SELECT COALESCE(SUM(credits), 0) AS total FROM topups WHERE user_id = ? AND status = 'paid' AND COALESCE(order_type, 'credits') = 'credits'",
      [userId]
    );
    return Number(rows[0]?.total || 0);
  } catch {
    return 0;
  }
}

async function getUserEffectiveTier(user, settings) {
  if (!user) return 'free';
  if (isUserPro(user)) return 'pro';
  if (user.plan_type === 'basic') return 'basic';
  const st = settings || (await getSettings());
  const minBasic = Math.max(1, parseInt(st.basic_min_topup_credits || '100', 10));
  const paidCr = user.total_topup_credits ?? (await getUserPaidTopupCredits(user.id));
  return paidCr >= minBasic ? 'basic' : 'free';
}

function getUserMaxDuration(tier, settings) {
  if (tier === 'pro') return Math.max(1, Math.min(30, parseInt(settings.pro_max_duration || '30', 10)));
  if (tier === 'basic') return Math.max(1, Math.min(30, parseInt(settings.basic_max_duration || '20', 10)));
  return Math.max(1, Math.min(30, parseInt(settings.free_max_duration || '5', 10)));
}

function getAvatarPublicUrl(avatarPath) {
  const file = path.basename(String(avatarPath || ''));
  if (!file || !/^[a-zA-Z0-9._-]+$/.test(file)) return '';
  const full = path.join(env.AVATAR_UPLOAD_DIR, file);
  if (!fs.existsSync(full)) return '';
  return `/api?action=avatar&file=${encodeURIComponent(file)}`;
}

async function expireUserBonusCredits(userId) {
  try {
    const [rows] = await pool.query(
      'SELECT credits, bonus_credits, bonus_expires_at FROM users WHERE id = ? LIMIT 1',
      [userId]
    );
    const row = rows[0];
    if (!row) return;
    const bCr = Number(row.bonus_credits || 0);
    const bExp = row.bonus_expires_at ? new Date(row.bonus_expires_at).getTime() : 0;
    if (bCr > 0 && bExp > 0 && bExp <= Date.now()) {
      const [res] = await pool.query(
        'UPDATE users SET bonus_credits = 0, bonus_expires_at = NULL WHERE id = ? AND bonus_credits > 0 AND bonus_expires_at IS NOT NULL AND bonus_expires_at <= NOW()',
        [userId]
      );
      if (res.affectedRows > 0) {
        await pool.query(
          "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'admin_adjust', ?)",
          [userId, -bCr, Number(row.credits || 0), 'Kredit Bonus kedaluwarsa (melewati masa berlaku 72 jam)']
        );
      }
    }
  } catch {}
}

async function currentUser(req) {
  const uid = req.session?.user_id;
  if (!uid) return null;

  await expireUserBonusCredits(uid);
  const [rows] = await pool.query(
    'SELECT id, name, email, role, status, credits, bonus_credits, bonus_expires_at, plan_type, pro_expires_at, avatar_path, created_at FROM users WHERE id = ? LIMIT 1',
    [uid]
  );
  const user = rows[0];
  if (!user || user.status !== 'active') {
    delete req.session.user_id;
    return null;
  }

  const settings = await getSettings();
  user.total_topup_credits = await getUserPaidTopupCredits(user.id);
  const tier = await getUserEffectiveTier(user, settings);

  if (tier === 'basic' && user.plan_type === 'free') {
    await pool.query("UPDATE users SET plan_type = 'basic' WHERE id = ? AND plan_type = 'free'", [user.id]).catch(() => {});
    user.plan_type = 'basic';
  }

  let bCr = Math.max(0, Number(user.bonus_credits || 0));
  let bExp = user.bonus_expires_at || null;
  let bTs = bCr > 0 && bExp ? Math.floor(new Date(bExp).getTime() / 1000) : 0;
  if (bTs > 0 && bTs <= Math.floor(Date.now() / 1000)) {
    bCr = 0;
    bExp = null;
    bTs = 0;
  }

  user.effective_tier = tier;
  user.is_pro = tier === 'pro';
  user.is_basic = tier === 'basic' || tier === 'pro';
  user.bonus_credits = bCr;
  user.bonus_expires_at = bExp;
  user.bonus_expires_ts = bTs;
  user.total_credits = Number(user.credits || 0) + bCr;
  user.max_duration = getUserMaxDuration(tier, settings);
  user.avatar_url = getAvatarPublicUrl(user.avatar_path);
  return user;
}

function detectBaseUrl(req) {
  if (env.APP_URL) return env.APP_URL;
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const scheme = req.secure || xfProto === 'https' ? 'https' : 'http';
  const host = String(req.headers.host || 'localhost').trim();
  return `${scheme}://${host}`;
}

function getClientNetworkInfo(req) {
  const remoteAddr = String(req.socket?.remoteAddress || req.ip || '').trim();
  const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
  const xRealIp = String(req.headers['x-real-ip'] || '').trim();
  const xffRaw = String(req.headers['x-forwarded-for'] || '').trim();
  const xffList = xffRaw ? xffRaw.split(',').map((p) => p.trim()).filter(Boolean) : [];

  const primaryIp = cfIp || xffList[0] || xRealIp || remoteAddr;
  const allIps = [...new Set([primaryIp, remoteAddr, cfIp, xRealIp, ...xffList].filter(Boolean))];
  const isProxy = Boolean(
    req.headers.via ||
      req.headers.forwarded ||
      req.headers['proxy-connection'] ||
      req.headers['x-proxy-id'] ||
      (!cfIp && xffList.length > 1)
  );

  return {
    primary_ip: primaryIp,
    forwarded_ip: allIps.slice(0, 3).join(','),
    all_ips: allIps,
    is_proxy: isProxy,
  };
}

async function getOrCreateReferralCode(userId) {
  const [rows] = await pool.query('SELECT name, referral_code FROM users WHERE id = ? LIMIT 1', [userId]);
  const row = rows[0];
  if (!row) return '';
  if (row.referral_code && String(row.referral_code).trim() !== '') {
    return String(row.referral_code).trim();
  }
  const uname = String(row.name || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  let code = uname.length >= 4 ? uname : `SKU${userId}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const [chk] = await pool.query('SELECT id FROM users WHERE LOWER(referral_code) = LOWER(?) AND id <> ? LIMIT 1', [code, userId]);
  if (chk.length > 0) {
    code = `SKU${userId}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  }
  await pool.query('UPDATE users SET referral_code = ? WHERE id = ?', [code, userId]).catch(() => {});
  return code;
}

async function settleTopupAsPaid(topupId, sourceNote = 'Pembayaran Online') {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [tRows] = await conn.query('SELECT * FROM topups WHERE id = ? FOR UPDATE', [topupId]);
    const topup = tRows[0];
    if (!topup) {
      await conn.rollback();
      return { settled: false, reason: 'not_found' };
    }
    if (topup.status === 'paid') {
      await conn.commit();
      return { settled: false, reason: 'already_paid', topup };
    }

    const [uRows] = await conn.query(
      'SELECT id, name, email, credits, referred_by, plan_type, pro_expires_at FROM users WHERE id = ? FOR UPDATE',
      [topup.user_id]
    );
    const user = uRows[0];
    if (!user) {
      await conn.rollback();
      return { settled: false, reason: 'user_not_found' };
    }

    const settings = await getSettings();
    const orderType = topup.order_type || 'credits';

    if (orderType === 'pro_upgrade') {
      let baseMs = Date.now();
      if (user.pro_expires_at) {
        const curMs = new Date(user.pro_expires_at).getTime();
        if (curMs > baseMs) baseMs = curMs;
      }
      const newExpiry = toMysqlDateTime(new Date(baseMs + 30 * 86400 * 1000));
      const bonusCredits = Number(topup.credits) > 0 ? Number(topup.credits) : Math.max(0, parseInt(settings.pro_bonus_credits || '15', 10));
      const newBalance = Number(user.credits) + bonusCredits;

      await conn.query("UPDATE users SET plan_type = 'pro', pro_expires_at = ?, credits = ? WHERE id = ?", [newExpiry, newBalance, user.id]);
      await conn.query("UPDATE topups SET status = 'paid', paid_at = NOW(), credits = ? WHERE id = ?", [bonusCredits, topupId]);
      const bonusNote = bonusCredits > 0 ? ` + Bonus ${bonusCredits} Credit` : '';
      await conn.query(
        "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'topup', ?)",
        [user.id, bonusCredits, newBalance, `${sourceNote} — Upgrade Member PRO 30 Hari${bonusNote} (${topup.ref_code})`]
      );
      await conn.commit();

      const proResult = { settled: true, order_type: 'pro_upgrade', pro_expires_at: newExpiry, new_balance: newBalance, credits: bonusCredits };
      notifyAdminTopupSuccess(topup, user, proResult, settings, sourceNote);
      return proResult;
    }

    const addCredits = Number(topup.credits);
    const newBalance = Number(user.credits) + addCredits;

    await conn.query('UPDATE users SET credits = ? WHERE id = ?', [newBalance, user.id]);
    await conn.query("UPDATE topups SET status = 'paid', paid_at = NOW() WHERE id = ?", [topupId]);
    if (topup.promo_id && Number(topup.discount_applied || 0) === 1) {
      await conn.query(
        'UPDATE promos SET discount_used = discount_used + 1 WHERE id = ? AND (discount_quota = 0 OR discount_used < discount_quota)',
        [topup.promo_id]
      );
    }
    await conn.query(
      "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'topup', ?)",
      [user.id, addCredits, newBalance, `${sourceNote} (${topup.ref_code})`]
    );

    if (user.plan_type === 'free') {
      const minBasic = Math.max(1, parseInt(settings.basic_min_topup_credits || '100', 10));
      const [sumRows] = await conn.query(
        "SELECT COALESCE(SUM(credits), 0) AS total FROM topups WHERE user_id = ? AND status = 'paid' AND COALESCE(order_type, 'credits') = 'credits'",
        [user.id]
      );
      if (Number(sumRows[0]?.total || 0) >= minBasic) {
        await conn.query("UPDATE users SET plan_type = 'basic' WHERE id = ? AND plan_type = 'free'", [user.id]);
      }
    }

    const referrerId = Number(user.referred_by || 0);
    if (referrerId > 0 && referrerId !== user.id) {
      const refPercent = Math.max(0, Math.min(100, parseFloat(settings.referral_bonus_percent || '10')));
      let bonusCr = refPercent > 0 ? Math.floor(addCredits * (refPercent / 100)) : 0;
      if (bonusCr === 0 && refPercent > 0 && addCredits >= 5) bonusCr = 1;
      if (bonusCr > 0) {
        const [rRows] = await conn.query('SELECT id, credits FROM users WHERE id = ? FOR UPDATE', [referrerId]);
        if (rRows[0]) {
          const refNewBal = Number(rRows[0].credits) + bonusCr;
          await conn.query('UPDATE users SET credits = ? WHERE id = ?', [refNewBal, referrerId]);
          await conn.query(
            "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'topup', ?)",
            [referrerId, bonusCr, refNewBal, `Bonus Referral ${refPercent}% dari ${user.name || 'Anggota'} (${topup.ref_code})`]
          );
        }
      }
    }

    await conn.commit();
    const crResult = { settled: true, order_type: 'credits', new_balance: newBalance, credits: addCredits };
    notifyAdminTopupSuccess(topup, user, crResult, settings, sourceNote);
    return crResult;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

const isRunPodWorker = (w) => String(w?.provider || 'comfy_tunnel') === 'runpod_serverless';

function normalizeRunPodBaseUrl(raw) {
  const v = String(raw || '').trim().replace(/\/+$/, '');
  if (!v) return '';
  const m = v.match(/^https?:\/\/api\.runpod\.ai\/v2\/([a-zA-Z0-9_-]+)/i);
  if (m) return `https://api.runpod.ai/v2/${m[1]}`;
  if (/^https?:\/\//i.test(v)) return v;
  const epId = v.replace(/[^a-zA-Z0-9_-]/g, '');
  return epId ? `https://api.runpod.ai/v2/${epId}` : '';
}

async function getActiveTunnels() {
  try {
    const [rows] = await pool.query(
      "SELECT id, name, url, COALESCE(provider, 'comfy_tunnel') AS provider, api_key, is_active, priority FROM tunnels WHERE is_active = 1 ORDER BY priority ASC, id ASC"
    );
    if (rows.length > 0) return rows;
  } catch {}
  return [{ id: 0, name: 'Worker #1', url: env.DEFAULT_TUNNEL_URL.replace(/\/+$/, ''), provider: 'comfy_tunnel', api_key: null, is_active: 1, priority: 1 }];
}

async function getTunnelById(tunnelId) {
  if (tunnelId && tunnelId > 0) {
    try {
      const [rows] = await pool.query(
        "SELECT id, name, url, COALESCE(provider, 'comfy_tunnel') AS provider, api_key, is_active, priority FROM tunnels WHERE id = ? LIMIT 1",
        [tunnelId]
      );
      if (rows[0]) {
        rows[0].url = isRunPodWorker(rows[0]) ? normalizeRunPodBaseUrl(rows[0].url) : String(rows[0].url).trim().replace(/\/+$/, '');
        return rows[0];
      }
    } catch {}
  }
  const list = await getActiveTunnels();
  const first = list[0];
  first.url = isRunPodWorker(first) ? normalizeRunPodBaseUrl(first.url) : String(first.url).trim().replace(/\/+$/, '');
  return first;
}

module.exports = {
  isValidUsername,
  toMysqlDateTime,
  getSettings,
  getEffectivePricePerCredit,
  calculateGenerateCredits,
  computePromoPackagePricing,
  isUserPro,
  getUserPaidTopupCredits,
  getUserEffectiveTier,
  getUserMaxDuration,
  getAvatarPublicUrl,
  currentUser,
  detectBaseUrl,
  getClientNetworkInfo,
  getOrCreateReferralCode,
  settleTopupAsPaid,
  isRunPodWorker,
  normalizeRunPodBaseUrl,
  getActiveTunnels,
  getTunnelById,
};
