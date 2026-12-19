const crypto = require('crypto');
const { pool } = require('../../config/db');
const {
  getSettings,
  getEffectivePricePerCredit,
  computePromoPackagePricing,
  currentUser,
  isUserPro,
  detectBaseUrl,
  settleTopupAsPaid,
} = require('../../services/core');
const {
  isMidtransReady,
  getMidtransPublicConfig,
  createMidtransSnapTransaction,
  checkMidtransTransactionStatus,
  isShopeePayReady,
  allocateUniqueShopeePayAmount,
  createShopeePayQrisTransaction,
  checkShopeePayQrisPayment,
} = require('../../services/payment');
const { checkRateLimit } = require('../../middleware/security');

function pickPaymentMethod(reqMethod, settings) {
  const mtReady = isMidtransReady(settings);
  const spReady = isShopeePayReady(settings);
  if (!mtReady && !spReady) return { error: 'Pembayaran online belum diaktifkan atau dikonfigurasi oleh admin.', status: 500 };

  const m = String(reqMethod || '').trim().toLowerCase();
  if (m === 'shopeepay' || m === 'shopeepay_qris') {
    if (!spReady) return { error: 'Metode pembayaran QRIS belum diaktifkan oleh admin.', status: 400 };
    return { method: 'shopeepay_qris' };
  }
  if (m === 'midtrans') {
    if (!mtReady) return { error: 'Metode pembayaran ini belum diaktifkan oleh admin.', status: 400 };
    return { method: 'midtrans' };
  }
  return { method: spReady ? 'shopeepay_qris' : 'midtrans' };
}

module.exports = {
  async create_topup(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`topup_${user.id}`, 15, 300)) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan membuat tagihan. Tunggu beberapa menit.' });
    }

    const settings = await getSettings();
    const pm = pickPaymentMethod(input.payment_method, settings);
    if (pm.error) return res.status(pm.status).json({ ok: false, error: pm.error });
    const paymentMethod = pm.method;

    const promoId = parseInt(input.promo_id || '0', 10) || 0;
    let credits = 0;
    let amount = 0;
    let origAmount = 0;
    let discPct = 0;
    let discApplied = 0;
    let note = 'Top up credit STUDIO-KU';

    if (promoId > 0) {
      const [pRows] = await pool.query('SELECT * FROM promos WHERE id = ? AND is_active = 1 LIMIT 1', [promoId]);
      const promo = pRows[0];
      if (!promo) return res.status(404).json({ ok: false, error: 'Paket promo tidak ditemukan atau nonaktif.' });
      const calc = computePromoPackagePricing(promo);
      if (calc.discount_percent > 0 && calc.discount_quota > 0) {
        const [[{ c: pend }]] = await pool.query(
          "SELECT COUNT(*) AS c FROM topups WHERE promo_id = ? AND discount_applied = 1 AND status = 'pending' AND created_at >= NOW() - INTERVAL 20 MINUTE",
          [promoId]
        );
        if (calc.discount_used + Number(pend) >= calc.discount_quota) {
          return res.status(409).json({ ok: false, error: 'Kuota promo diskon untuk paket ini sudah penuh.' });
        }
      }
      credits = calc.total_credits;
      origAmount = calc.original_price_idr;
      discPct = calc.discount_percent;
      discApplied = discPct > 0 ? 1 : 0;
      amount = calc.final_price_idr;
      note = `Paket ${promo.name} (${credits} Credit${discPct > 0 ? ` - Diskon ${discPct}%` : ''})`;
    } else {
      const minCr = Math.max(1, Number(settings.min_topup_credits || 10));
      credits = parseInt(input.credits || '0', 10) || 0;
      if (credits < minCr) return res.status(400).json({ ok: false, error: `Minimal top-up adalah ${minCr} credit.` });
      const ppc = getEffectivePricePerCredit(settings);
      amount = credits * ppc;
      note = `Top-up ${credits} Credit @ Rp ${ppc.toLocaleString('id-ID')}`;
    }

    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const refCode = `SKU-${user.id}-${stamp}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const baseUrl = detectBaseUrl(req);

    let paymentId = '';
    let payAmount = amount;
    let qrUrl = '';
    let checkoutUrl = '';
    let expiryTime = '';
    let midtransMeta = null;
    let shopeepayMeta = null;

    if (paymentMethod === 'shopeepay_qris') {
      const uniqueAmount = await allocateUniqueShopeePayAmount(amount);
      const sp = await createShopeePayQrisTransaction(settings, uniqueAmount);
      if (!sp.ok) return res.status(502).json({ ok: false, error: `Gagal membuat tagihan QRIS: ${sp.error}` });
      paymentId = refCode;
      payAmount = sp.pay_amount;
      qrUrl = sp.qris_url;
      checkoutUrl = sp.qris_url;
      expiryTime = sp.expires_at;
      shopeepayMeta = {
        qris_url: qrUrl,
        expires_at: expiryTime,
        expires_in: sp.expires_in,
        unique_code: Math.max(0, payAmount - amount),
      };
    } else {
      const mt = await createMidtransSnapTransaction(settings, refCode, amount, note, user, `${baseUrl}/wallet?tab=topup&topup_ref=${refCode}`);
      if (!mt.ok) return res.status(502).json({ ok: false, error: `Gagal membuat transaksi pembayaran: ${mt.error}` });
      paymentId = mt.snap_token;
      checkoutUrl = mt.redirect_url;
      midtransMeta = { ...getMidtransPublicConfig(settings), snap_token: mt.snap_token, redirect_url: mt.redirect_url };
    }

    const [ins] = await pool.query(
      "INSERT INTO topups (user_id, ref_code, payment_id, promo_id, discount_applied, payment_method, pay_usd, credits, requested_amount, pay_amount, qr_url, checkout_url, expiry_time, status) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'pending')",
      [user.id, refCode, paymentId, promoId > 0 ? promoId : null, discApplied, paymentMethod, credits, amount, payAmount, qrUrl, checkoutUrl, expiryTime]
    );

    res.json({
      ok: true,
      topup_id: Number(ins.insertId),
      payment_method: paymentMethod,
      pay_usd: null,
      midtrans: midtransMeta,
      shopeepay: shopeepayMeta,
      ref_code: refCode,
      payment_id: paymentId,
      credits,
      credits_total: credits,
      original_amount: origAmount > 0 ? origAmount : amount,
      discount_percent: discPct,
      price_per_credit: Math.round(amount / Math.max(1, credits)),
      order_amount: amount,
      pay_amount: payAmount,
      qr_url: qrUrl,
      checkout_url: checkoutUrl,
      expiry_time: expiryTime,
    });
  },

  async create_pro_upgrade(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`pro_${user.id}`, 15, 300)) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan upgrade PRO. Tunggu beberapa menit.' });
    }

    const settings = await getSettings();
    const pm = pickPaymentMethod(input.payment_method, settings);
    if (pm.error) return res.status(pm.status).json({ ok: false, error: pm.error });
    const paymentMethod = pm.method;

    const amount = Math.max(1000, Number(settings.pro_monthly_price || 100000));
    const proBonus = Math.max(0, Number(settings.pro_bonus_credits || 15));
    const refCode = `PRO-${user.id}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const finishUrl = `${detectBaseUrl(req)}/account?tab=pro&topup_ref=${refCode}`;
    const note = `Upgrade Member PRO STUDIO-KU (30 Hari${proBonus > 0 ? ` + Bonus ${proBonus} Credit` : ''})`;

    let paymentId = '';
    let payAmount = amount;
    let qrUrl = '';
    let checkoutUrl = '';
    let expiryTime = '';
    let midtransMeta = null;
    let shopeepayMeta = null;

    if (paymentMethod === 'shopeepay_qris') {
      const uniqueAmount = await allocateUniqueShopeePayAmount(amount);
      const sp = await createShopeePayQrisTransaction(settings, uniqueAmount);
      if (!sp.ok) return res.status(502).json({ ok: false, error: `Gagal membuat tagihan QRIS: ${sp.error}` });
      paymentId = refCode;
      payAmount = sp.pay_amount;
      qrUrl = sp.qris_url;
      checkoutUrl = sp.qris_url;
      expiryTime = sp.expires_at;
      shopeepayMeta = {
        qris_url: qrUrl,
        expires_at: expiryTime,
        expires_in: sp.expires_in,
        unique_code: Math.max(0, payAmount - amount),
      };
    } else {
      const mt = await createMidtransSnapTransaction(settings, refCode, amount, note, user, finishUrl);
      if (!mt.ok) return res.status(502).json({ ok: false, error: `Gagal membuat pembayaran Upgrade PRO: ${mt.error}` });
      paymentId = mt.snap_token;
      checkoutUrl = mt.redirect_url;
      midtransMeta = { ...getMidtransPublicConfig(settings), snap_token: mt.snap_token, redirect_url: mt.redirect_url };
    }

    await pool.query(
      "INSERT INTO topups (user_id, ref_code, payment_id, promo_id, order_type, payment_method, pay_usd, credits, requested_amount, pay_amount, qr_url, checkout_url, expiry_time, status) VALUES (?, ?, ?, NULL, 'pro_upgrade', ?, NULL, ?, ?, ?, ?, ?, ?, 'pending')",
      [user.id, refCode, paymentId, paymentMethod, proBonus, amount, payAmount, qrUrl, checkoutUrl, expiryTime]
    );

    res.json({
      ok: true,
      order_type: 'pro_upgrade',
      payment_method: paymentMethod,
      pay_usd: null,
      midtrans: midtransMeta,
      shopeepay: shopeepayMeta,
      payment_id: paymentId,
      ref_code: refCode,
      credits: proBonus,
      pay_amount: payAmount,
      qr_url: qrUrl,
      checkout_url: checkoutUrl,
      expiry_time: expiryTime,
    });
  },

  async check_topup(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const paymentIdIn = String(req.query.payment_id || input.payment_id || '').trim();
    const refCodeIn = String(req.query.ref_code || input.ref_code || '').trim();
    if (!paymentIdIn && !refCodeIn) {
      return res.status(400).json({ ok: false, error: 'payment_id atau ref_code wajib diisi.' });
    }

    const sql = paymentIdIn
      ? 'SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds FROM topups WHERE payment_id = ? AND user_id = ? LIMIT 1'
      : 'SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds FROM topups WHERE ref_code = ? AND user_id = ? LIMIT 1';
    const [rows] = await pool.query(sql, [paymentIdIn || refCodeIn, user.id]);
    const topup = rows[0];
    if (!topup) return res.status(404).json({ ok: false, error: 'Transaksi tidak ditemukan.' });

    if (topup.status === 'paid') {
      const uFresh = await currentUser(req);
      return res.json({
        ok: true,
        status: 'paid',
        order_type: topup.order_type || 'credits',
        is_pro: isUserPro(uFresh),
        effective_tier: uFresh?.effective_tier || 'free',
        pro_expires_at: uFresh?.pro_expires_at || null,
        new_balance: Number(uFresh?.credits || 0),
        credits: Number(topup.credits),
        credits_added: Number(topup.credits),
      });
    }

    if (!topup.payment_id) return res.json({ ok: true, status: topup.status });

    const settings = await getSettings();
    const pm = String(topup.payment_method || 'midtrans').toLowerCase();
    let mStatus = 'pending';
    let settleSrc = 'Pembayaran Online';

    if (pm === 'shopeepay_qris') {
      const ageSec = Math.max(0, Number(topup.age_seconds || 0));
      if (!isShopeePayReady(settings)) {
        return res.json({ ok: true, status: topup.status, payment_method: pm, gateway_error: 'Metode pembayaran QRIS belum diaktifkan oleh admin.' });
      }
      const startTime = Math.max(0, Math.floor(Date.now() / 1000) - ageSec - 300);
      const spSt = await checkShopeePayQrisPayment(settings, Number(topup.pay_amount), startTime);
      settleSrc = 'Pembayaran QRIS';

      if (spSt.ok && spSt.paid) {
        const trxId = String(spSt.transaction?.transactionId || spSt.transaction?.id || '').trim();
        let duplicate = false;
        if (trxId) {
          const [dup] = await pool.query("SELECT id FROM topups WHERE provider_trx_id = ? AND id <> ? AND status = 'paid' LIMIT 1", [trxId, topup.id]);
          if (dup.length) duplicate = true;
        }
        if (!duplicate) {
          if (trxId) {
            await pool.query("UPDATE topups SET provider_trx_id = ? WHERE id = ? AND status = 'pending'", [trxId, topup.id]).catch(() => {});
          }
          mStatus = 'paid';
        }
      } else if (!spSt.ok) {
        return res.json({ ok: true, status: topup.status, payment_method: pm, gateway_error: spSt.error || 'Gateway tidak merespons' });
      } else if (ageSec > 1800 && topup.status === 'pending') {
        mStatus = 'expired';
      }
    } else {
      if (!isMidtransReady(settings)) return res.json({ ok: true, status: topup.status, payment_method: 'midtrans' });
      const mtSt = await checkMidtransTransactionStatus(settings, topup.ref_code);
      if (!mtSt.ok) return res.json({ ok: true, status: topup.status, payment_method: 'midtrans' });
      mStatus = mtSt.status || 'pending';
    }

    if (mStatus === 'paid') {
      const settled = await settleTopupAsPaid(Number(topup.id), settleSrc);
      const uFresh = await currentUser(req);
      return res.json({
        ok: true,
        status: 'paid',
        payment_method: pm,
        order_type: topup.order_type || 'credits',
        is_pro: isUserPro(uFresh),
        effective_tier: uFresh?.effective_tier || 'free',
        pro_expires_at: uFresh?.pro_expires_at || settled.pro_expires_at || null,
        new_balance: Number(settled.new_balance ?? uFresh?.credits ?? 0),
        credits: Number(topup.credits),
        credits_added: Number(topup.credits),
      });
    }

    if (['expired', 'cancelled', 'failed'].includes(mStatus)) {
      const dbSt = mStatus === 'failed' ? 'cancelled' : mStatus;
      await pool.query("UPDATE topups SET status = ? WHERE id = ? AND status = 'pending'", [dbSt, topup.id]);
      return res.json({ ok: true, status: dbSt, payment_method: pm });
    }

    res.json({ ok: true, status: topup.status, payment_method: pm });
  },

  async my_topups(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const [items] = await pool.query(
      `SELECT t.ref_code, t.payment_id, t.order_type, COALESCE(t.payment_method, 'qris') AS payment_method,
              t.pay_usd, t.credits, t.credits AS credits_total, t.requested_amount, t.pay_amount,
              t.qr_url, t.checkout_url, t.expiry_time, t.status,
              CASE WHEN COALESCE(t.order_type, 'credits') = 'pro_upgrade' THEN 'Upgrade Member PRO'
                   WHEN p.name IS NOT NULL AND p.name <> '' THEN p.name
                   ELSE CONCAT('Top-Up ', t.credits, ' Credit') END AS package_name,
              DATE_FORMAT(t.created_at, '%d/%m %H:%i') AS created_at
       FROM topups t LEFT JOIN promos p ON p.id = t.promo_id
       WHERE t.user_id = ? ORDER BY t.id DESC LIMIT 20`,
      [user.id]
    );
    res.json({ ok: true, items });
  },
};
