const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const env = require('../../config/env');
const { pool } = require('../../config/db');
const {
  getSettings,
  getEffectivePricePerCredit,
  computePromoPackagePricing,
  getAvatarPublicUrl,
  detectBaseUrl,
  getClientNetworkInfo,
  getOrCreateReferralCode,
  toMysqlDateTime,
} = require('../../services/core');
const {
  isMidtransReady,
  getMidtransPublicConfig,
  isShopeePayReady,
} = require('../../services/payment');
const { checkRateLimit } = require('../../middleware/security');

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function detectImageMimeFromBuffer(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return null;
}

async function grantUserBonusCredits(conn, userId, amount, note) {
  const [rows] = await conn.query(
    'SELECT credits, bonus_credits, bonus_expires_at FROM users WHERE id = ? FOR UPDATE',
    [userId]
  );
  const row = rows[0] || {};
  const mainCr = Number(row.credits || 0);
  let curBonus = Number(row.bonus_credits || 0);
  if (curBonus > 0 && row.bonus_expires_at && new Date(row.bonus_expires_at).getTime() <= Date.now()) {
    curBonus = 0;
  }
  const newBonus = curBonus + Math.max(0, amount);
  const newExpDate = new Date(Date.now() + 259200 * 1000);
  const newExp = toMysqlDateTime(newExpDate);

  await conn.query('UPDATE users SET bonus_credits = ?, bonus_expires_at = ? WHERE id = ?', [newBonus, newExp, userId]);
  const totalBal = mainCr + newBonus;
  await conn.query(
    "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'admin_adjust', ?)",
    [userId, amount, totalBal, `${note} (Kredit Bonus 72 jam)`]
  );
  return {
    credits: mainCr,
    bonus_credits: newBonus,
    total_credits: totalBal,
    bonus_expires_at: newExp,
    bonus_expires_ts: Math.floor(newExpDate.getTime() / 1000),
  };
}

module.exports = {
  async me(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const settings = await getSettings();
    const [rawPromos] = await pool.query(
      'SELECT id, name, credits, bonus_credits, price_idr, discount_percent, discount_quota, discount_used, promo_label, badge, is_active, sort_order FROM promos WHERE is_active = 1 ORDER BY sort_order ASC, id ASC'
    );
    const promos = rawPromos.map((rp) => computePromoPackagePricing(rp));

    res.json({
      ok: true,
      user,
      pricing: {
        price_per_credit: Number(settings.price_per_credit),
        promo_active: Number(settings.promo_active) === 1,
        promo_price_per_credit: Number(settings.promo_price_per_credit),
        effective_price: getEffectivePricePerCredit(settings),
        promo_label: settings.promo_label,
        min_topup_credits: Number(settings.min_topup_credits),
        advanced_mode_fee: 0,
        pro_monthly_price: Math.max(1000, Number(settings.pro_monthly_price || 100000)),
        pro_bonus_credits: Math.max(0, Number(settings.pro_bonus_credits || 15)),
        basic_min_topup_credits: Math.max(1, Number(settings.basic_min_topup_credits || 100)),
        free_max_duration: Math.max(1, Math.min(30, Number(settings.free_max_duration || 5))),
        basic_max_duration: Math.max(1, Math.min(30, Number(settings.basic_max_duration || 20))),
        pro_max_duration: Math.max(1, Math.min(30, Number(settings.pro_max_duration || 30))),
        midtrans_enabled: isMidtransReady(settings),
        midtrans_config: getMidtransPublicConfig(settings),
        shopeepay_enabled: isShopeePayReady(settings),
        rates: {
          480: Number(settings.rate_480),
          720: Number(settings.rate_720),
          1080: Number(settings.rate_1080),
        },
      },
      promos,
      features: {
        missions_enabled: Number(settings.missions_enabled ?? 1) === 1,
        enable_generate_global: Number(settings.enable_generate_global ?? 1) === 1,
        enable_mode_video: Number(settings.enable_mode_video ?? 1) === 1,
        enable_mode_image: Number(settings.enable_mode_image ?? 1) === 1,
        enable_res_480: Number(settings.enable_res_480 ?? 1) === 1,
        enable_res_720: Number(settings.enable_res_720 ?? 1) === 1,
        enable_res_1080: Number(settings.enable_res_1080 ?? 1) === 1,
        enable_multi_ref: Number(settings.enable_multi_ref ?? 1) === 1,
        enable_noise_seed: Number(settings.enable_noise_seed ?? 1) === 1,
        enable_advanced_features: Number(settings.enable_advanced_features ?? 1) === 1,
        enable_public_share: Number(settings.enable_public_share ?? 1) === 1,
      },
    });
  },

  async update_profile(req, res, { requireAuthUser }) {
    if (!(await requireAuthUser())) return;
    res.status(403).json({
      ok: false,
      error: 'Username dan email tidak dapat diubah. Anda hanya dapat mengganti password.',
    });
  },

  async avatar(req, res) {
    const file = path.basename(String(req.query.file || ''));
    if (!file || !/^[a-zA-Z0-9._-]+$/.test(file)) return res.status(404).end();
    const ext = path.extname(file).replace('.', '').toLowerCase();
    const map = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
    if (!map[ext]) return res.status(404).end();
    const full = path.join(env.AVATAR_UPLOAD_DIR, file);
    if (!fs.existsSync(full)) return res.status(404).end();
    res.setHeader('Content-Type', map[ext]);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(full);
  },

  async upload_avatar(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });

    const file = (req.files || []).find((f) => f.fieldname === 'avatar');
    if (!file || !file.buffer) return res.status(400).json({ ok: false, error: 'Pilih file gambar foto profil terlebih dahulu.' });
    if (file.size > 3 * 1024 * 1024) return res.status(400).json({ ok: false, error: 'Ukuran foto profil maksimal 3 MB.' });

    const mime = detectImageMimeFromBuffer(file.buffer);
    if (!mime || !MIME_TO_EXT[mime]) {
      return res.status(400).json({ ok: false, error: 'Format foto profil harus JPG, PNG, WEBP, atau GIF.' });
    }

    if (!fs.existsSync(env.AVATAR_UPLOAD_DIR)) fs.mkdirSync(env.AVATAR_UPLOAD_DIR, { recursive: true });
    const newFile = `av_${user.id}_${Math.floor(Date.now() / 1000)}_${crypto.randomBytes(4).toString('hex')}.${MIME_TO_EXT[mime]}`;
    fs.writeFileSync(path.join(env.AVATAR_UPLOAD_DIR, newFile), file.buffer);

    const oldFile = path.basename(String(user.avatar_path || ''));
    if (oldFile && oldFile !== newFile) {
      const oldFull = path.join(env.AVATAR_UPLOAD_DIR, oldFile);
      if (fs.existsSync(oldFull)) fs.unlinkSync(oldFull);
    }

    await pool.query('UPDATE users SET avatar_path = ? WHERE id = ?', [newFile, user.id]);
    res.json({ ok: true, avatar_url: getAvatarPublicUrl(newFile), message: 'Foto profil berhasil diperbarui.' });
  },

  async remove_avatar(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });

    const oldFile = path.basename(String(user.avatar_path || ''));
    if (oldFile) {
      const oldFull = path.join(env.AVATAR_UPLOAD_DIR, oldFile);
      if (fs.existsSync(oldFull)) fs.unlinkSync(oldFull);
    }
    await pool.query('UPDATE users SET avatar_path = NULL WHERE id = ?', [user.id]);
    res.json({ ok: true, avatar_url: '', message: 'Foto profil berhasil dihapus.' });
  },

  async change_password(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const curPass = String(input.current_password || '');
    const newPass = String(input.new_password || '');
    if (!curPass || newPass.length < 6) {
      return res.status(400).json({ ok: false, error: 'Password lama wajib diisi dan password baru minimal 6 karakter.' });
    }
    const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ? LIMIT 1', [user.id]);
    const hash = String(rows[0]?.password_hash || '').replace(/^\$2y\$/, '$2a$');
    if (!(await bcrypt.compare(curPass, hash))) {
      return res.status(400).json({ ok: false, error: 'Password saat ini tidak sesuai.' });
    }
    const newHash = await bcrypt.hash(newPass, 10);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);
    res.json({ ok: true, message: 'Password berhasil diperbarui.' });
  },

  async list_prompts(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const [items] = await pool.query(
      "SELECT id, title, prompt_text, DATE_FORMAT(created_at, '%d/%m %H:%i') AS created_at FROM saved_prompts WHERE user_id = ? ORDER BY id DESC LIMIT 100",
      [user.id]
    );
    res.json({ ok: true, items });
  },

  async save_prompt(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    const text = String(input.prompt_text || '').trim();
    if (!text) return res.status(400).json({ ok: false, error: 'Isi prompt tidak boleh kosong.' });
    const title = String(input.title || '').trim() || (text.slice(0, 42) + (text.length > 42 ? '...' : ''));
    const [ins] = await pool.query('INSERT INTO saved_prompts (user_id, title, prompt_text) VALUES (?, ?, ?)', [
      user.id,
      title,
      text,
    ]);
    res.json({ ok: true, id: Number(ins.insertId) });
  },

  async delete_prompt(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const id = parseInt(input.id || req.query.id || '0', 10);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'ID prompt tidak valid.' });
    await pool.query('DELETE FROM saved_prompts WHERE id = ? AND user_id = ?', [id, user.id]);
    res.json({ ok: true });
  },

  async my_referral(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const code = await getOrCreateReferralCode(user.id);
    const settings = await getSettings();
    const pct = Math.max(0, Math.min(100, Number(settings.referral_bonus_percent || 10)));
    const refUrl = `${detectBaseUrl(req)}/auth?tab=register&ref=${encodeURIComponent(code)}`;

    const [invited] = await pool.query(
      "SELECT name, status, DATE_FORMAT(created_at, '%d/%m/%Y') AS joined_at FROM users WHERE referred_by = ? ORDER BY id DESC LIMIT 100",
      [user.id]
    );
    const [[{ cnt: invitedCount }]] = await pool.query('SELECT COUNT(*) AS cnt FROM users WHERE referred_by = ?', [user.id]);
    const [bonuses] = await pool.query(
      "SELECT change_amount, note, DATE_FORMAT(created_at, '%d/%m %H:%i') AS created_at FROM credit_logs WHERE user_id = ? AND change_amount > 0 AND (note LIKE '%referral%' OR note LIKE '%Referral%') ORDER BY id DESC LIMIT 50",
      [user.id]
    );
    const [[{ total: totBonus }]] = await pool.query(
      "SELECT COALESCE(SUM(change_amount), 0) AS total FROM credit_logs WHERE user_id = ? AND change_amount > 0 AND (note LIKE '%referral%' OR note LIKE '%Referral%')",
      [user.id]
    );
    const [chRows] = await pool.query('SELECT COALESCE(referral_code_changed, 0) AS changed FROM users WHERE id = ? LIMIT 1', [user.id]).catch(() => [[{ changed: 0 }]]);

    res.json({
      ok: true,
      referral_code: code,
      referral_url: refUrl,
      referral_code_changed: Number(chRows[0]?.changed || 0) === 1,
      bonus_percent: pct,
      invited_count: Number(invitedCount || 0),
      total_bonus: Number(totBonus || 0),
      invited,
      bonuses,
    });
  },

  async update_referral_code(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`refchg_${user.id}`, 10, 300)) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. Tunggu beberapa menit.' });
    }
    const newCode = String(input.referral_code || '').trim();
    if (!/^[A-Za-z0-9_-]{4,24}$/.test(newCode)) {
      return res.status(400).json({ ok: false, error: 'Kode referral harus 4–24 karakter (huruf, angka, -, _).' });
    }
    const [uRows] = await pool.query('SELECT referral_code, COALESCE(referral_code_changed, 0) AS changed FROM users WHERE id = ? LIMIT 1', [user.id]);
    const uRow = uRows[0];
    if (!uRow) return res.status(404).json({ ok: false, error: 'Akun tidak ditemukan.' });
    if (Number(uRow.changed) === 1) return res.status(403).json({ ok: false, error: 'Kode referral hanya dapat diubah sekali saja.' });
    if (String(uRow.referral_code || '').toLowerCase() === newCode.toLowerCase()) {
      return res.status(400).json({ ok: false, error: 'Kode referral baru sama dengan kode Anda saat ini.' });
    }
    const [dup] = await pool.query('SELECT id FROM users WHERE LOWER(referral_code) = LOWER(?) AND id <> ? LIMIT 1', [newCode, user.id]);
    if (dup.length) return res.status(409).json({ ok: false, error: 'Kode referral sudah digunakan oleh member lain.' });

    await pool.query('UPDATE users SET referral_code = ?, referral_code_changed = 1 WHERE id = ? AND COALESCE(referral_code_changed, 0) = 0', [newCode, user.id]);
    res.json({
      ok: true,
      referral_code: newCode,
      referral_url: `${detectBaseUrl(req)}/auth?tab=register&ref=${encodeURIComponent(newCode)}`,
      referral_code_changed: true,
      message: 'Kode referral berhasil diubah! Perubahan hanya dapat dilakukan sekali.',
    });
  },

  async list_missions(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const settings = await getSettings();
    if (Number(settings.missions_enabled ?? 1) !== 1) {
      return res.json({ ok: true, enabled: false, items: [], missions: [] });
    }

    const [missions] = await pool.query('SELECT * FROM missions WHERE is_active = 1 ORDER BY sort_order ASC, id ASC');
    const [[{ c: genDone }]] = await pool.query("SELECT COUNT(*) AS c FROM generations WHERE user_id = ? AND status = 'completed'", [user.id]);
    const [[{ c: shareDone }]] = await pool.query('SELECT COUNT(*) AS c FROM generations WHERE user_id = ? AND share_token IS NOT NULL', [user.id]);
    const [[{ c: refDone }]] = await pool.query("SELECT COUNT(*) AS c FROM users WHERE referred_by = ? AND status = 'active'", [user.id]);
    const [[{ total: topupDoneRaw }]] = await pool.query(
      "SELECT COALESCE(SUM(credits), 0) AS total FROM topups WHERE user_id = ? AND status = 'paid' AND COALESCE(order_type, 'credits') = 'credits'",
      [user.id]
    );
    const topupDone = Number(topupDoneRaw || 0);

    const today = new Date().toISOString().slice(0, 10);
    const [claims] = await pool.query('SELECT mission_id, claim_period, status, created_at FROM mission_claims WHERE user_id = ?', [user.id]);
    const claimMap = new Map(claims.map((c) => [`${c.mission_id}|${c.claim_period}`, c]));

    const items = missions.map((m) => {
      const mid = Number(m.id);
      const cd = Number(m.cooldown_hours || 0);
      const period = cd >= 24 ? today : 'once';
      const claim = claimMap.get(`${mid}|${period}`) || null;

      let eligible = true;
      let hint = '';
      const targetCredits = Math.max(0, Number(m.target_credits || 0));
      const rewardCredits = Math.max(1, Number(m.reward_credits || 1));
      let progressCurrent = 0;
      let progressTarget = 0;
      let progressPercent = 0;

      if (m.mission_type === 'action_generate' && Number(genDone) < 1) {
        eligible = false;
        hint = 'Selesaikan minimal 1 generate video terlebih dahulu.';
      } else if (m.mission_type === 'action_share' && Number(shareDone) < 1) {
        eligible = false;
        hint = 'Klik tombol Bagikan (Share) pada salah satu hasil video Anda.';
      } else if (m.mission_type === 'action_referral' && Number(refDone) < 1) {
        eligible = false;
        hint = 'Undang minimal 1 teman mendaftar melalui link referral Anda.';
      } else if (m.mission_type === 'action_topup') {
        progressTarget = Math.max(1, targetCredits);
        progressCurrent = Math.min(topupDone, progressTarget);
        progressPercent = Math.min(100, Math.round((progressCurrent / progressTarget) * 100));
        if (topupDone < progressTarget) {
          eligible = false;
          hint = `Progres top-up: ${topupDone} / ${progressTarget} Credit (kurang ${progressTarget - topupDone} Credit lagi).`;
        } else {
          hint = `Target tercapai! Total top-up Anda: ${topupDone} / ${progressTarget} Credit.`;
        }
      }

      let stateStr = 'available';
      if (claim) {
        stateStr = claim.status;
        if (stateStr === 'rejected') hint = 'Bukti sebelumnya ditolak admin. Anda dapat mengirim bukti ulang.';
      } else if (!eligible) {
        stateStr = 'locked';
      }

      return {
        id: mid,
        code: m.code,
        title: m.title,
        description: m.description,
        reward_credits: rewardCredits,
        target_credits: targetCredits,
        progress_current: progressCurrent,
        progress_target: progressTarget,
        progress_percent: progressPercent,
        mission_type: m.mission_type,
        target_url: m.target_url || '',
        cooldown_hours: cd,
        require_approval: Number(m.require_approval) === 1,
        state: stateStr,
        status: stateStr,
        can_claim: stateStr === 'available' || stateStr === 'rejected',
        hint,
        progress_text: hint,
        started_at: Number(req.session.mission_starts?.[mid] || 0),
      };
    });

    res.json({ ok: true, enabled: true, paid_topup_credits: topupDone, items, missions: items });
  },

  async start_mission(req, res, { input, requireAuthUser }) {
    if (!(await requireAuthUser())) return;
    if (Number((await getSettings()).missions_enabled ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: 'Fitur misi sedang dinonaktifkan oleh admin.' });
    }
    const mid = parseInt(input.mission_id || '0', 10);
    if (mid <= 0) return res.status(400).json({ ok: false, error: 'ID misi tidak valid.' });
    if (!req.session.mission_starts) req.session.mission_starts = {};
    const nowSec = Math.floor(Date.now() / 1000);
    req.session.mission_starts[mid] = nowSec;
    res.json({ ok: true, started_at: nowSec, wait_seconds: 10 });
  },

  async claim_mission(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`mission_${user.id}`, 10, 300)) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak pengajuan misi. Tunggu beberapa menit.' });
    }
    if (Number((await getSettings()).missions_enabled ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: 'Fitur misi sedang dinonaktifkan oleh admin.' });
    }

    const mid = parseInt(input.mission_id || '0', 10);
    const proofText = String(input.proof_text || '').trim();
    let deviceHash = String(input.device_hash || '').replace(/[^a-fA-F0-9_-]/g, '');
    let cookieTok = String(req.cookies?.studioku_dev_id || input.cookie_token || input.device_token || '').replace(/[^a-fA-F0-9_-]/g, '');

    if (mid <= 0) return res.status(400).json({ ok: false, error: 'ID misi tidak valid.' });
    if (!deviceHash) {
      deviceHash = crypto.createHash('sha256').update(`${req.headers['user-agent'] || ''}|${req.headers['accept-language'] || ''}`).digest('hex');
    }
    if (!cookieTok) {
      cookieTok = crypto.randomBytes(16).toString('hex');
      res.cookie('studioku_dev_id', cookieTok, { maxAge: 31536000 * 1000, path: '/', httpOnly: true, sameSite: 'lax' });
    }

    const [mRows] = await pool.query('SELECT * FROM missions WHERE id = ? AND is_active = 1 LIMIT 1', [mid]);
    const m = mRows[0];
    if (!m) return res.status(404).json({ ok: false, error: 'Misi tidak ditemukan atau sudah nonaktif.' });

    const isTopupQuest = m.mission_type === 'action_topup';
    const net = getClientNetworkInfo(req);
    const allIps = net.all_ips.length ? net.all_ips : [net.primary_ip];

    if (!isTopupQuest && net.is_proxy) {
      return res.status(403).json({ ok: false, error: 'Klaim ditolak: koneksi proxy/VPN terdeteksi.' });
    }

    if (!isTopupQuest) {
      const [[{ c: recent }]] = await pool.query(
        'SELECT COUNT(*) AS c FROM mission_claims WHERE (user_id = ? OR ip_address = ?) AND created_at >= NOW() - INTERVAL 15 SECOND',
        [user.id, net.primary_ip]
      );
      if (Number(recent) > 0) return res.status(429).json({ ok: false, error: 'Terlalu cepat! Tunggu 15 detik sebelum klaim berikutnya.' });

      const [[{ c: dayCnt }]] = await pool.query(
        'SELECT COUNT(*) AS c FROM mission_claims WHERE ip_address = ? AND created_at >= NOW() - INTERVAL 24 HOUR',
        [net.primary_ip]
      );
      if (Number(dayCnt) >= 10) return res.status(429).json({ ok: false, error: 'Batas klaim harian dari IP ini telah tercapai.' });
    }

    const cd = isTopupQuest ? 0 : Number(m.cooldown_hours || 0);
    const period = cd >= 24 ? new Date().toISOString().slice(0, 10) : 'once';

    const [uDup] = await pool.query(
      'SELECT id, status FROM mission_claims WHERE mission_id = ? AND user_id = ? AND claim_period = ? LIMIT 1',
      [mid, user.id, period]
    );
    let existingRejectedId = 0;
    if (uDup[0]) {
      if (uDup[0].status === 'rejected') {
        existingRejectedId = Number(uDup[0].id);
      } else {
        const msg =
          uDup[0].status === 'pending'
            ? 'Bukti misi ini sudah dikirim dan sedang menunggu persetujuan admin.'
            : cd >= 24
              ? 'Anda sudah mengklaim misi ini hari ini. Kembali lagi besok!'
              : 'Anda sudah pernah mengklaim misi ini.';
        return res.status(409).json({ ok: false, error: msg });
      }
    }

    if (!isTopupQuest) {
      const ph = allIps.map(() => '?').join(',');
      const [cross] = await pool.query(
        `SELECT id FROM mission_claims WHERE mission_id = ? AND claim_period = ? AND status IN ('approved','pending') AND (ip_address IN (${ph}) OR device_hash = ? OR (cookie_token <> '' AND cookie_token = ?)) LIMIT 1`,
        [mid, period, ...allIps, deviceHash, cookieTok]
      );
      if (cross.length) {
        return res.status(409).json({ ok: false, error: 'Misi ini sudah diklaim dari perangkat atau IP yang sama.' });
      }
    }

    if (m.mission_type === 'action_generate') {
      const [[{ c }]] = await pool.query("SELECT COUNT(*) AS c FROM generations WHERE user_id = ? AND status = 'completed'", [user.id]);
      if (Number(c) < 1) return res.status(400).json({ ok: false, error: 'Selesaikan minimal 1 generate video terlebih dahulu.' });
    } else if (m.mission_type === 'action_share') {
      const [[{ c }]] = await pool.query('SELECT COUNT(*) AS c FROM generations WHERE user_id = ? AND share_token IS NOT NULL', [user.id]);
      if (Number(c) < 1) return res.status(400).json({ ok: false, error: 'Bagikan minimal 1 video ke publik terlebih dahulu.' });
    } else if (m.mission_type === 'action_referral') {
      const [[{ c }]] = await pool.query("SELECT COUNT(*) AS c FROM users WHERE referred_by = ? AND status = 'active'", [user.id]);
      if (Number(c) < 1) return res.status(400).json({ ok: false, error: 'Undang minimal 1 teman melalui link referral Anda.' });
    } else if (isTopupQuest) {
      const targetCr = Math.max(1, Number(m.target_credits || 0));
      const [[{ total }]] = await pool.query(
        "SELECT COALESCE(SUM(credits), 0) AS total FROM topups WHERE user_id = ? AND status = 'paid' AND COALESCE(order_type, 'credits') = 'credits'",
        [user.id]
      );
      if (Number(total) < targetCr) {
        return res.status(400).json({ ok: false, error: `Total top-up lunas Anda ${total} / ${targetCr} Credit.` });
      }
    } else if (m.mission_type === 'external_link' && String(m.target_url || '').trim()) {
      const startedAt = Number(req.session.mission_starts?.[mid] || 0);
      const elapsed = startedAt > 0 ? Math.floor(Date.now() / 1000) - startedAt : -1;
      if (startedAt <= 0) return res.status(400).json({ ok: false, error: 'Klik "Buka Link" terlebih dahulu lalu tunggu 10 detik.' });
      if (elapsed < 10) return res.status(400).json({ ok: false, error: `Tunggu ${10 - elapsed} detik lagi sebelum klaim.` });
    }

    const needApprove = Number(m.require_approval) === 1 || m.mission_type === 'manual_proof';
    if (needApprove && proofText.length < 4) {
      return res.status(400).json({ ok: false, error: 'Masukkan bukti penyelesaian tugas (minimal 4 karakter).' });
    }

    const reward = Math.max(1, Number(m.reward_credits || 1));
    const claimStatus = needApprove ? 'pending' : 'approved';
    const conn = await pool.getConnection();
    let newBalance = null;
    let bonusGrant = null;

    try {
      await conn.beginTransaction();
      const proofSave = proofText ? proofText.slice(0, 250) : null;
      if (existingRejectedId > 0) {
        await conn.query(
          'UPDATE mission_claims SET status=?, proof_text=?, reward_credits=?, ip_address=?, device_hash=?, cookie_token=?, created_at=NOW() WHERE id=?',
          [claimStatus, proofSave, reward, net.primary_ip, deviceHash, cookieTok, existingRejectedId]
        );
      } else {
        await conn.query(
          'INSERT INTO mission_claims (mission_id, user_id, claim_period, status, proof_text, reward_credits, ip_address, device_hash, cookie_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [mid, user.id, period, claimStatus, proofSave, reward, net.primary_ip, deviceHash, cookieTok]
        );
      }

      if (claimStatus === 'approved') {
        if (isTopupQuest) {
          const [uLock] = await conn.query('SELECT credits, bonus_credits, bonus_expires_at FROM users WHERE id = ? FOR UPDATE', [user.id]);
          const uRow = uLock[0] || {};
          const newMain = Number(uRow.credits || 0) + reward;
          let curBonus = Number(uRow.bonus_credits || 0);
          if (curBonus > 0 && uRow.bonus_expires_at && new Date(uRow.bonus_expires_at).getTime() <= Date.now()) curBonus = 0;
          await conn.query('UPDATE users SET credits = ? WHERE id = ?', [newMain, user.id]);
          const newTotal = newMain + curBonus;
          await conn.query(
            "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'topup', ?)",
            [user.id, reward, newTotal, `Bonus Quest Top-Up 10%: ${m.title}`]
          );
          bonusGrant = {
            credits: newMain,
            bonus_credits: curBonus,
            total_credits: newTotal,
            bonus_expires_ts: curBonus > 0 && uRow.bonus_expires_at ? Math.floor(new Date(uRow.bonus_expires_at).getTime() / 1000) : 0,
          };
          newBalance = newTotal;
        } else {
          bonusGrant = await grantUserBonusCredits(conn, user.id, reward, `Hadiah Misi: ${m.title}`);
          newBalance = bonusGrant.total_credits;
        }
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ ok: false, error: 'Misi ini sudah pernah diklaim.' });
      throw err;
    } finally {
      conn.release();
    }

    if (req.session.mission_starts) delete req.session.mission_starts[mid];

    res.json({
      ok: true,
      status: claimStatus,
      reward,
      new_balance: newBalance,
      credits: bonusGrant?.credits ?? null,
      bonus_credits: bonusGrant?.bonus_credits ?? null,
      total_credits: newBalance,
      bonus_expires_ts: bonusGrant?.bonus_expires_ts || 0,
      message:
        claimStatus === 'approved'
          ? isTopupQuest
            ? `Quest Top-Up selesai! +${reward} Credit ditambahkan ke saldo utama Anda.`
            : `Misi selesai! +${reward} Kredit Bonus (berlaku 72 jam) ditambahkan ke saldo Anda.`
          : 'Bukti misi berhasil dikirim! Kredit Bonus akan masuk setelah diverifikasi admin.',
    });
  },

  async chat_unread(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const [[{ c }]] = await pool.query('SELECT COUNT(*) AS c FROM member_messages WHERE receiver_id = ? AND is_read = 0', [user.id]);
    res.json({ ok: true, unread_dm: Number(c || 0) });
  },

  async chat_bootstrap(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const q = String(req.query.q || '').trim().replace(/^@+/, '');
    const isViewerAdmin = user.role === 'admin';

    const [[{ c: unreadDm }]] = await pool.query('SELECT COUNT(*) AS c FROM member_messages WHERE receiver_id = ? AND is_read = 0', [user.id]);
    const [convs] = await pool.query(
      `SELECT u.id AS peer_id, u.name AS peer_username, u.role AS peer_role, u.avatar_path AS peer_avatar,
              MAX(m.id) AS last_msg_id,
              SUM(CASE WHEN m.receiver_id = ? AND m.is_read = 0 THEN 1 ELSE 0 END) AS unread_count
       FROM member_messages m
       JOIN users u ON u.id = CASE WHEN m.sender_id = ? THEN m.receiver_id ELSE m.sender_id END
       WHERE m.receiver_id IS NOT NULL AND (m.sender_id = ? OR m.receiver_id = ?) AND u.status = 'active'
       GROUP BY u.id, u.name, u.role, u.avatar_path
       ORDER BY last_msg_id DESC LIMIT 40`,
      [user.id, user.id, user.id, user.id]
    );

    if (convs.length) {
      const ids = convs.map((c) => c.last_msg_id);
      const [lms] = await pool.query(
        `SELECT id, message, DATE_FORMAT(created_at, '%d/%m %H:%i') AS time_str FROM member_messages WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids
      );
      const lmMap = new Map(lms.map((l) => [Number(l.id), l]));
      for (const c of convs) {
        const lm = lmMap.get(Number(c.last_msg_id));
        if (c.peer_role === 'admin') c.peer_username = 'Administrator';
        c.peer_avatar_url = getAvatarPublicUrl(c.peer_avatar);
        delete c.peer_avatar;
        c.last_message = lm ? String(lm.message).slice(0, 60) : '';
        c.last_time = lm ? lm.time_str : '';
        c.unread_count = Number(c.unread_count || 0);
      }
    }

    let members = [];
    if (q.length >= 2) {
      const roleFilter = isViewerAdmin ? '' : " AND role <> 'admin'";
      const [mRows] = await pool.query(
        `SELECT id, name AS username, role, avatar_path FROM users WHERE status = 'active' AND id <> ?${roleFilter} AND LOWER(name) LIKE LOWER(?) ORDER BY name ASC LIMIT 25`,
        [user.id, `%${q}%`]
      );
      members = mRows.map((mb) => ({
        id: mb.id,
        username: mb.role === 'admin' ? 'Administrator' : mb.username,
        role: mb.role,
        avatar_url: getAvatarPublicUrl(mb.avatar_path),
      }));
    }

    let adminPeer = null;
    if (!isViewerAdmin) {
      const [aRows] = await pool.query("SELECT id, avatar_path FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1");
      if (aRows[0]) {
        adminPeer = {
          id: Number(aRows[0].id),
          username: 'Administrator',
          role: 'admin',
          avatar_url: getAvatarPublicUrl(aRows[0].avatar_path),
        };
      }
    }

    res.json({
      ok: true,
      me: {
        id: user.id,
        username: isViewerAdmin ? 'Administrator' : user.name,
        role: user.role,
        avatar_url: getAvatarPublicUrl(user.avatar_path),
      },
      admin_peer: adminPeer,
      unread_dm: Number(unreadDm || 0),
      conversations: convs,
      members,
    });
  },

  async chat_messages(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const peerId = parseInt(req.query.peer_id || '0', 10);
    if (peerId <= 0 || peerId === user.id) {
      return res.status(400).json({ ok: false, error: 'Pilih member tujuan percakapan pribadi (DM) terlebih dahulu.' });
    }

    const [pRows] = await pool.query("SELECT id, name AS username, role, avatar_path FROM users WHERE id = ? AND status = 'active' LIMIT 1", [peerId]);
    const peer = pRows[0];
    if (!peer) return res.status(404).json({ ok: false, error: 'Member tidak ditemukan atau nonaktif.' });
    if (peer.role === 'admin') peer.username = 'Administrator';
    peer.avatar_url = getAvatarPublicUrl(peer.avatar_path);
    delete peer.avatar_path;

    await pool.query('UPDATE member_messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ? AND is_read = 0', [peerId, user.id]);
    const [rows] = await pool.query(
      `SELECT m.id, m.sender_id, m.receiver_id, m.message, m.is_read,
              DATE_FORMAT(m.created_at, '%d/%m %H:%i') AS created_at,
              u.name AS sender_username, u.role AS sender_role, u.avatar_path AS sender_avatar
       FROM member_messages m
       JOIN users u ON u.id = m.sender_id
       WHERE (m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?)
       ORDER BY m.id DESC LIMIT 100`,
      [user.id, peerId, peerId, user.id]
    );
    const messages = rows.reverse().map((rm) => ({
      ...rm,
      sender_username: rm.sender_role === 'admin' ? 'Administrator' : rm.sender_username,
      sender_avatar_url: getAvatarPublicUrl(rm.sender_avatar),
      sender_avatar: undefined,
    }));

    const [[{ c: unreadDm }]] = await pool.query('SELECT COUNT(*) AS c FROM member_messages WHERE receiver_id = ? AND is_read = 0', [user.id]);
    res.json({ ok: true, mode: 'dm', peer, unread_dm: Number(unreadDm || 0), messages });
  },

  async chat_send(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`chat_${user.id}`, 25, 60)) {
      return res.status(429).json({ ok: false, error: 'Anda mengirim pesan terlalu cepat. Tunggu sebentar.' });
    }
    const peerId = parseInt(input.peer_id || '0', 10);
    const msg = String(input.message || '').trim();
    if (!msg) return res.status(400).json({ ok: false, error: 'Pesan tidak boleh kosong.' });
    if (msg.length > 1000) return res.status(400).json({ ok: false, error: 'Pesan maksimal 1000 karakter.' });
    if (peerId <= 0 || peerId === user.id) return res.status(400).json({ ok: false, error: 'Pilih member tujuan DM terlebih dahulu.' });

    const nowMs = Date.now();
    if (req.session.last_chat_send_ms && nowMs - req.session.last_chat_send_ms < 900) {
      return res.status(429).json({ ok: false, error: 'Terlalu cepat mengirim pesan. Tunggu sebentar.' });
    }
    req.session.last_chat_send_ms = nowMs;

    const [chk] = await pool.query("SELECT id FROM users WHERE id = ? AND status = 'active' LIMIT 1", [peerId]);
    if (!chk.length) return res.status(404).json({ ok: false, error: 'Member tujuan tidak ditemukan atau nonaktif.' });

    const [ins] = await pool.query('INSERT INTO member_messages (sender_id, receiver_id, message, is_read) VALUES (?, ?, ?, 0)', [user.id, peerId, msg]);
    res.json({ ok: true, id: Number(ins.insertId) });
  },

  async chat_delete(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    const id = parseInt(input.id || '0', 10);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'ID pesan tidak valid.' });
    if (user.role === 'admin') {
      await pool.query('DELETE FROM member_messages WHERE id = ?', [id]);
    } else {
      await pool.query('DELETE FROM member_messages WHERE id = ? AND sender_id = ?', [id, user.id]);
    }
    res.json({ ok: true });
  },
};
