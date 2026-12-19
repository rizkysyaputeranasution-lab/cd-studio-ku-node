const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const env = require('../../config/env');
const { pool } = require('../../config/db');
const {
  isValidUsername,
  getSettings,
  computePromoPackagePricing,
  detectBaseUrl,
  settleTopupAsPaid,
  isRunPodWorker,
  normalizeRunPodBaseUrl,
  getActiveTunnels,
  getTunnelById,
  toMysqlDateTime,
} = require('../../services/core');
const { callTelegramBotApi, sendAdminTelegramNotification } = require('../../services/telegram');
const { testShopeePayGateway } = require('../../services/payment');
const { runPodAuthHeaders, fetchWithTimeout } = require('../../services/workflow');
const {
  getGoogleDriveConfig,
  clearGoogleDriveTokenCache,
  getGoogleDriveAccessToken,
  uploadFileToGoogleDrive,
  deleteGoogleDriveFile,
} = require('../../services/gdrive');
const {
  detectMimeType,
  unlinkLocalThumb,
  unlinkLocalMediaFromUrl,
} = require('../../services/media');

const ALLOWED_SETTINGS = [
  'price_per_credit', 'promo_active', 'promo_price_per_credit', 'promo_label',
  'rate_480', 'rate_720', 'rate_1080', 'min_topup_credits', 'signup_free_credits',
  'advanced_mode_fee', 'pro_monthly_price', 'pro_bonus_credits', 'missions_enabled',
  'basic_min_topup_credits', 'free_max_duration', 'basic_max_duration', 'pro_max_duration',
  'enable_generate_global', 'enable_mode_video', 'enable_mode_image',
  'enable_res_480', 'enable_res_720', 'enable_res_1080',
  'enable_multi_ref', 'enable_noise_seed', 'enable_advanced_features', 'enable_public_share',
  'auto_free_memory', 'referral_bonus_percent',
  'midtrans_enabled', 'midtrans_mode', 'midtrans_server_key', 'midtrans_client_key',
  'shopeepay_enabled', 'shopeepay_base_url', 'shopeepay_api_key', 'shopeepay_token',
  'tg_notify_enabled', 'tg_bot_token', 'tg_admin_chat_id',
  'enable_google_auth', 'google_client_id', 'google_client_secret', 'google_redirect_uri',
  'gdrive_enabled', 'gdrive_folder_id', 'gdrive_client_id', 'gdrive_client_secret',
  'gdrive_refresh_token', 'gdrive_delete_local',
  'ads_enabled', 'ads_popup_enabled', 'ads_popup_title', 'ads_popup_image', 'ads_popup_html',
  'ads_popup_url', 'ads_popup_delay_sec', 'ads_popup_cooldown_min',
  'ads_redirect_enabled', 'ads_redirect_url', 'ads_redirect_trigger', 'ads_redirect_cooldown_min',
  'ads_banner_top_enabled', 'ads_banner_top_html', 'ads_banner_bottom_enabled', 'ads_banner_bottom_html',
  'ads_custom_script_enabled', 'ads_custom_script_code',
];

module.exports = {
  async stats(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const tunnels = await getActiveTunnels();
    if (!tunnels.length) return res.status(503).json({ ok: false, online_count: 0, total_count: 0, error: 'Belum ada server render aktif.' });

    let onlineCount = 0;
    await Promise.all(
      tunnels.map(async (t) => {
        const isRp = isRunPodWorker(t);
        const base = isRp ? normalizeRunPodBaseUrl(t.url) : String(t.url).replace(/\/+$/, '');
        const r = await fetchWithTimeout(isRp ? `${base}/health` : `${base}/system_stats`, { headers: isRp ? runPodAuthHeaders(t) : {} }, 7000);
        if (r.ok && r.body.startsWith('{')) { onlineCount++; return; }
        if (!isRp) {
          const fb = await fetchWithTimeout(`${base}/queue`, {}, 5000);
          if (fb.ok && fb.body.includes('queue_running')) onlineCount++;
        }
      })
    );
    if (onlineCount === 0) return res.status(502).json({ ok: false, online_count: 0, total_count: tunnels.length, error: 'Semua server render sedang offline.' });
    res.json({ ok: true, online_count: onlineCount, total_count: tunnels.length });
  },

  async admin_dashboard(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const settings = await getSettings();
    const [users] = await pool.query(
      "SELECT id, name, email, role, status, credits, CASE WHEN bonus_credits > 0 AND (bonus_expires_at IS NULL OR bonus_expires_at > NOW()) THEN bonus_credits ELSE 0 END AS bonus_credits, bonus_expires_at, plan_type, DATE_FORMAT(pro_expires_at, '%d/%m/%Y') AS pro_expires_fmt, pro_expires_at, DATE_FORMAT(created_at, '%d/%m/%Y') AS created_at FROM users ORDER BY id DESC"
    );
    const [rawPromos] = await pool.query('SELECT * FROM promos ORDER BY sort_order ASC, id ASC');
    const [topups] = await pool.query('SELECT t.*, u.name AS user_name, u.email AS user_email FROM topups t JOIN users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 50');
    const [logs] = await pool.query('SELECT l.*, u.name AS user_name, u.email AS user_email FROM credit_logs l JOIN users u ON u.id = l.user_id ORDER BY l.id DESC LIMIT 60');
    res.json({ ok: true, settings, users, promos: rawPromos.map(computePromoPackagePricing), topups, logs });
  },

  async admin_save_settings(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    for (const k of ALLOWED_SETTINGS) {
      if (Object.prototype.hasOwnProperty.call(input, k)) {
        await pool.query(
          'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
          [k, String(input[k] ?? '').trim()]
        );
      }
    }
    res.json({ ok: true, message: 'Pengaturan tarif & promo berhasil disimpan.' });
  },

  async admin_test_shopeepay(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const saved = await getSettings();
    const cfg = {
      shopeepay_enabled: '1',
      shopeepay_base_url: String(input.shopeepay_base_url || saved.shopeepay_base_url || '').trim(),
      shopeepay_api_key: String(input.shopeepay_api_key || saved.shopeepay_api_key || '').trim(),
      shopeepay_token: String(input.shopeepay_token || saved.shopeepay_token || '').trim(),
    };
    const r = await testShopeePayGateway(cfg);
    if (r.ok) return res.json(r);
    res.status(400).json({ ok: false, error: r.error || 'Gagal terhubung ke Gateway QRIS ShopeePay.' });
  },

  async admin_test_tg_notify(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const saved = await getSettings();
    const cfg = {
      ...saved,
      tg_notify_enabled: '1',
      tg_bot_token: String(input.tg_bot_token || saved.tg_bot_token || '').trim(),
      tg_admin_chat_id: String(input.tg_admin_chat_id || saved.tg_admin_chat_id || '').trim(),
    };
    const msg = `✅ <b>TES NOTIFIKASI TELEGRAM ADMIN</b>\nPlatform: <b>STUDIO-KU</b>\n\nKoneksi notifikasi otomatis transaksi top-up berhasil terhubung!\nWaktu: ${new Date().toLocaleString('id-ID')}`;
    const r = await sendAdminTelegramNotification(msg, cfg);
    if (r.ok) return res.json({ ok: true, message: `Pesan tes Telegram berhasil dikirim ke ${r.sent || 1} Chat ID admin.` });
    res.status(400).json({ ok: false, error: r.error || 'Gagal mengirim pesan tes Telegram.' });
  },

  async admin_detect_tg_chat_id(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const token = String(input.tg_bot_token || (await getSettings()).tg_bot_token || '').trim();
    if (!token) return res.status(400).json({ ok: false, error: 'Masukkan Telegram Bot Token terlebih dahulu.' });
    const r = await callTelegramBotApi(token, 'getUpdates', { limit: 25 });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });

    const found = new Map();
    for (const u of r.result || []) {
      const msg = u.message || u.channel_post || u.my_chat_member;
      if (msg?.chat?.id !== undefined) {
        const cid = String(msg.chat.id);
        const title = String(msg.chat.title || `${msg.chat.first_name || ''} ${msg.chat.last_name || ''}`).trim() || 'Chat';
        const uname = msg.chat.username ? ` (@${msg.chat.username})` : '';
        found.set(cid, { chat_id: cid, label: `${title}${uname}`, type: msg.chat.type || '' });
      }
    }
    const list = [...found.values()];
    if (!list.length) return res.status(404).json({ ok: false, error: 'Belum ada pesan masuk ke bot. Kirim /start ke bot lalu coba lagi.' });
    const latest = list[list.length - 1];
    res.json({ ok: true, chat_id: latest.chat_id, chats: list, message: `Chat ID terdeteksi: ${latest.chat_id} (${latest.label})` });
  },

  async admin_save_promo(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10) || 0;
    const name = String(input.name || '').trim();
    if (!name) return res.status(400).json({ ok: false, error: 'Nama paket wajib diisi.' });
    const vals = [
      name,
      Math.max(1, parseInt(input.credits || '10', 10)),
      Math.max(0, parseInt(input.bonus_credits || '0', 10)),
      Math.max(1000, parseInt(input.price_idr || '15000', 10)),
      Math.max(0, Math.min(90, parseInt(input.discount_percent || '0', 10))),
      Math.max(0, parseInt(input.discount_quota || '0', 10)),
      Math.max(0, parseInt(input.discount_used || '0', 10)),
      String(input.promo_label || '').trim().slice(0, 80),
      String(input.badge || '').trim().slice(0, 60),
      Number(input.is_active ?? 1) === 1 ? 1 : 0,
      parseInt(input.sort_order || '0', 10) || 0,
    ];
    if (id > 0) {
      await pool.query('UPDATE promos SET name=?, credits=?, bonus_credits=?, price_idr=?, discount_percent=?, discount_quota=?, discount_used=?, promo_label=?, badge=?, is_active=?, sort_order=? WHERE id=?', [...vals, id]);
    } else {
      await pool.query('INSERT INTO promos (name, credits, bonus_credits, price_idr, discount_percent, discount_quota, discount_used, promo_label, badge, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', vals);
    }
    res.json({ ok: true });
  },

  async admin_delete_promo(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'ID promo tidak valid.' });
    await pool.query('DELETE FROM promos WHERE id = ?', [id]);
    res.json({ ok: true });
  },

  async admin_adjust_credits(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const uid = parseInt(input.user_id || '0', 10);
    const delta = parseInt(input.delta || '0', 10);
    const note = String(input.note || 'Penyesuaian saldo oleh admin').trim();
    if (uid <= 0 || delta === 0) return res.status(400).json({ ok: false, error: 'User ID & jumlah credit wajib diisi.' });

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT credits FROM users WHERE id = ? FOR UPDATE', [uid]);
      if (!rows[0]) { await conn.rollback(); return res.status(404).json({ ok: false, error: 'Anggota tidak ditemukan.' }); }
      const newBal = Math.max(0, Number(rows[0].credits) + delta);
      await conn.query('UPDATE users SET credits = ? WHERE id = ?', [newBal, uid]);
      await conn.query("INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'admin_adjust', ?)", [uid, delta, newBal, note]);
      await conn.commit();
      res.json({ ok: true, new_balance: newBal });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  async admin_update_user(req, res, { input, requireAdminUser }) {
    const admin = await requireAdminUser();
    if (!admin) return;
    const uid = parseInt(input.user_id || '0', 10);
    if (uid <= 0) return res.status(400).json({ ok: false, error: 'User ID tidak valid.' });

    if (['free', 'basic', 'pro'].includes(input.plan_type)) {
      if (input.plan_type === 'pro') {
        const days = Math.max(1, Math.min(3650, parseInt(input.pro_days || '30', 10)));
        const proBonus = Math.max(0, Number((await getSettings()).pro_bonus_credits || 15));
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          const [r] = await conn.query('SELECT credits FROM users WHERE id = ? FOR UPDATE', [uid]);
          const newBal = Number(r[0]?.credits || 0) + proBonus;
          await conn.query("UPDATE users SET plan_type='pro', pro_expires_at=DATE_ADD(GREATEST(COALESCE(pro_expires_at, NOW()), NOW()), INTERVAL ? DAY), credits=? WHERE id=?", [days, newBal, uid]);
          if (proBonus > 0) {
            await conn.query("INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'admin_adjust', ?)", [uid, proBonus, newBal, `Bonus Upgrade Member PRO (+${proBonus} Credit) oleh Admin`]);
          }
          await conn.commit();
        } finally {
          conn.release();
        }
      } else {
        await pool.query('UPDATE users SET plan_type = ?, pro_expires_at = NULL WHERE id = ?', [input.plan_type, uid]);
      }
      if (!input.role && !input.status) return res.json({ ok: true });
    }

    const role = ['member', 'admin'].includes(input.role) ? input.role : 'member';
    const status = ['active', 'suspended'].includes(input.status) ? input.status : 'active';
    if (uid === admin.id && (role !== 'admin' || status !== 'active')) {
      return res.status(400).json({ ok: false, error: 'Tidak dapat menurunkan role atau menonaktifkan akun sendiri.' });
    }
    await pool.query('UPDATE users SET role = ?, status = ? WHERE id = ?', [role, status, uid]);
    res.json({ ok: true });
  },

  async admin_create_user(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const uname = String(input.username || input.name || '').trim();
    const email = String(input.email || '').trim().toLowerCase();
    const pass = String(input.password || '');
    const role = ['member', 'admin'].includes(input.role) ? input.role : 'member';
    const plan = ['free', 'basic', 'pro'].includes(input.plan_type) ? input.plan_type : 'free';
    const credits = Math.max(0, parseInt(input.credits || '0', 10));
    const proDays = Math.max(1, Math.min(3650, parseInt(input.pro_days || '30', 10)));

    if (!isValidUsername(uname)) return res.status(400).json({ ok: false, error: 'Username harus 3–30 karakter (tanpa spasi).' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Format email tidak valid.' });
    if (pass.length < 6) return res.status(400).json({ ok: false, error: 'Password minimal 6 karakter.' });

    const [dup] = await pool.query('SELECT id, name FROM users WHERE LOWER(name)=LOWER(?) OR LOWER(email)=LOWER(?) LIMIT 1', [uname, email]);
    if (dup[0]) return res.status(409).json({ ok: false, error: dup[0].name.toLowerCase() === uname.toLowerCase() ? 'Username sudah digunakan.' : 'Email sudah terdaftar.' });

    const hash = await bcrypt.hash(pass, 10);
    const proExp = plan === 'pro' ? toMysqlDateTime(new Date(Date.now() + proDays * 86400 * 1000)) : null;
    await pool.query(
      "INSERT INTO users (name, email, password_hash, role, status, credits, plan_type, pro_expires_at, referral_code) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)",
      [uname, email, hash, role, credits, plan, proExp, uname]
    );
    res.json({ ok: true, message: `Akun @${uname} berhasil dibuat.` });
  },

  async admin_edit_user(req, res, { input, requireAdminUser }) {
    const admin = await requireAdminUser();
    if (!admin) return;
    const uid = parseInt(input.user_id || '0', 10);
    const uname = String(input.username || input.name || '').trim();
    const email = String(input.email || '').trim().toLowerCase();
    const role = ['member', 'admin'].includes(input.role) ? input.role : 'member';
    const status = ['active', 'suspended'].includes(input.status) ? input.status : 'active';
    const plan = ['free', 'basic', 'pro'].includes(input.plan_type) ? input.plan_type : 'free';
    const proDays = parseInt(input.pro_days || '0', 10) || 0;

    if (uid <= 0 || !isValidUsername(uname) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, error: 'Data anggota tidak valid.' });
    }
    if (uid === admin.id && (role !== 'admin' || status !== 'active')) {
      return res.status(400).json({ ok: false, error: 'Tidak dapat menurunkan role atau menonaktifkan akun sendiri.' });
    }
    const [dup] = await pool.query('SELECT id FROM users WHERE (LOWER(name)=LOWER(?) OR LOWER(email)=LOWER(?)) AND id <> ? LIMIT 1', [uname, email, uid]);
    if (dup.length) return res.status(409).json({ ok: false, error: 'Username atau email sudah digunakan.' });

    if (plan === 'pro') {
      if (proDays > 0) {
        await pool.query("UPDATE users SET name=?, email=?, referral_code=?, role=?, status=?, plan_type='pro', pro_expires_at=DATE_ADD(GREATEST(COALESCE(pro_expires_at, NOW()), NOW()), INTERVAL ? DAY) WHERE id=?", [uname, email, uname, role, status, Math.min(3650, proDays), uid]);
      } else {
        await pool.query("UPDATE users SET name=?, email=?, referral_code=?, role=?, status=?, plan_type='pro', pro_expires_at=COALESCE(pro_expires_at, DATE_ADD(NOW(), INTERVAL 30 DAY)) WHERE id=?", [uname, email, uname, role, status, uid]);
      }
    } else {
      await pool.query('UPDATE users SET name=?, email=?, referral_code=?, role=?, status=?, plan_type=?, pro_expires_at=NULL WHERE id=?', [uname, email, uname, role, status, plan, uid]);
    }
    res.json({ ok: true, message: `Akun @${uname} berhasil diperbarui.` });
  },

  async admin_reset_password(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const uid = parseInt(input.user_id || '0', 10);
    const pass = String(input.new_password || '');
    if (uid <= 0 || pass.length < 6) return res.status(400).json({ ok: false, error: 'Password baru minimal 6 karakter.' });
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(pass, 10), uid]);
    res.json({ ok: true });
  },

  async admin_delete_user(req, res, { input, requireAdminUser }) {
    const admin = await requireAdminUser();
    if (!admin) return;
    const uid = parseInt(input.user_id || '0', 10);
    if (uid <= 0 || uid === admin.id) return res.status(400).json({ ok: false, error: 'Tidak dapat menghapus akun ini.' });
    await pool.query('DELETE FROM users WHERE id = ?', [uid]);
    res.json({ ok: true });
  },

  async admin_approve_topup(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const topupId = parseInt(input.topup_id || '0', 10);
    if (topupId <= 0) return res.status(400).json({ ok: false, error: 'ID topup tidak valid.' });
    const r = await settleTopupAsPaid(topupId, 'Approve Manual Admin');
    if (!r.settled) {
      return res.status(400).json({ ok: false, error: r.reason === 'already_paid' ? 'Transaksi sudah lunas.' : 'Transaksi tidak ditemukan.' });
    }
    res.json({ ok: true, result: r });
  },

  async admin_generations(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const [rows] = await pool.query(
      "SELECT g.id AS gen_id, g.prompt_id AS id, g.prompt, g.resolution, g.width, g.height, g.duration, g.steps, g.seed, g.credits_used, g.thumb_path, g.gdrive_thumb_id, g.video_url AS src, g.is_gallery_template, g.gallery_title, g.gallery_uses, DATE_FORMAT(g.gallery_published_at, '%d/%m %H:%i') AS gallery_published_at, DATE_FORMAT(g.created_at, '%d/%m %H:%i') AS created_at, u.name AS user_name, u.email AS user_email FROM generations g JOIN users u ON u.id = g.user_id WHERE g.status = 'completed' AND g.video_url IS NOT NULL ORDER BY g.id DESC"
    );
    const items = rows.map((r) => {
      const tp = path.basename(String(r.thumb_path || '').trim());
      let thumbUrl = '';
      if (r.gdrive_thumb_id) thumbUrl = `api.php?action=gdrive_thumb&id=${encodeURIComponent(r.id)}`;
      else if (tp && fs.existsSync(path.join(env.OUTPUT_THUMB_DIR, tp))) thumbUrl = `api.php?action=local_view&kind=thumb&f=${encodeURIComponent(tp)}`;
      return { ...r, thumbUrl, is_gallery_template: Number(r.is_gallery_template || 0), gallery_uses: Number(r.gallery_uses || 0), thumb_path: undefined, gdrive_thumb_id: undefined };
    });
    res.json({ ok: true, items });
  },

  async admin_toggle_gallery_template(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const pid = String(input.id || '').trim();
    const publish = input.publish && String(input.publish) !== '0' ? 1 : 0;
    const title = String(input.title || '').trim().slice(0, 120);
    if (!pid) return res.status(400).json({ ok: false, error: 'ID render wajib diisi.' });
    const [rows] = await pool.query("SELECT id, prompt, gallery_title FROM generations WHERE prompt_id = ? AND status = 'completed' LIMIT 1", [pid]);
    if (!rows[0]) return res.status(404).json({ ok: false, error: 'Hasil render tidak ditemukan.' });

    if (publish === 1) {
      const finalTitle = title || String(rows[0].gallery_title || '').trim() || String(rows[0].prompt || '').slice(0, 60) || 'Template Prompt Studio';
      await pool.query('UPDATE generations SET is_gallery_template=1, gallery_title=?, gallery_published_at=NOW() WHERE prompt_id=?', [finalTitle, pid]);
      return res.json({ ok: true, is_gallery_template: 1, gallery_title: finalTitle });
    }
    await pool.query('UPDATE generations SET is_gallery_template=0 WHERE prompt_id=?', [pid]);
    res.json({ ok: true, is_gallery_template: 0, gallery_title: rows[0].gallery_title || '' });
  },

  async admin_delete_generation(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const pid = String(input.id || req.query.id || '').trim();
    if (!pid) return res.status(400).json({ ok: false, error: 'ID render wajib diisi.' });
    const [rows] = await pool.query('SELECT video_url, grid_url, thumb_path, gdrive_file_id, gdrive_thumb_id FROM generations WHERE prompt_id = ? LIMIT 1', [pid]);
    if (rows[0]) {
      unlinkLocalMediaFromUrl(rows[0].video_url);
      unlinkLocalMediaFromUrl(rows[0].grid_url);
      unlinkLocalThumb(rows[0].thumb_path);
      if (rows[0].gdrive_file_id) await deleteGoogleDriveFile(rows[0].gdrive_file_id);
      if (rows[0].gdrive_thumb_id) await deleteGoogleDriveFile(rows[0].gdrive_thumb_id);
    }
    await pool.query('DELETE FROM generations WHERE prompt_id = ?', [pid]);
    res.json({ ok: true });
  },

  async admin_save_tunnel(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10) || 0;
    const name = String(input.name || '').trim();
    const provider = input.provider === 'runpod_serverless' ? 'runpod_serverless' : 'comfy_tunnel';
    const url = provider === 'runpod_serverless' ? normalizeRunPodBaseUrl(input.url) : String(input.url || '').trim().replace(/\/+$/, '');
    const apiKey = String(input.api_key || '').trim();
    const priority = parseInt(input.priority || '1', 10) || 1;
    const active = Number(input.is_active ?? 1) === 1 ? 1 : 0;

    if (!name || !/^https?:\/\//i.test(url)) return res.status(400).json({ ok: false, error: 'Nama worker & URL valid wajib diisi.' });
    if (provider === 'runpod_serverless' && id === 0 && !apiKey) return res.status(400).json({ ok: false, error: 'RunPod API Key wajib diisi.' });

    if (id > 0) {
      if (apiKey) await pool.query('UPDATE tunnels SET name=?, url=?, provider=?, api_key=?, priority=?, is_active=? WHERE id=?', [name, url, provider, apiKey, priority, active, id]);
      else await pool.query('UPDATE tunnels SET name=?, url=?, provider=?, priority=?, is_active=? WHERE id=?', [name, url, provider, priority, active, id]);
    } else {
      await pool.query('INSERT INTO tunnels (name, url, provider, api_key, priority, is_active) VALUES (?, ?, ?, ?, ?, ?)', [name, url, provider, apiKey || null, priority, active]);
    }
    res.json({ ok: true, message: 'Worker berhasil disimpan.' });
  },

  async admin_delete_tunnel(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'ID tunnel tidak valid.' });
    await pool.query('DELETE FROM tunnels WHERE id = ?', [id]);
    res.json({ ok: true });
  },

  async admin_queue(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const [tunnels] = await pool.query("SELECT id, name, url, COALESCE(provider,'comfy_tunnel') AS provider, api_key, is_active, priority FROM tunnels ORDER BY priority ASC, id ASC");
    const workers = [];
    const running = [];
    const pending = [];
    const allPids = [];

    await Promise.all(
      tunnels.map(async (t) => {
        const isRp = isRunPodWorker(t);
        const base = isRp ? normalizeRunPodBaseUrl(t.url) : String(t.url).replace(/\/+$/, '');
        if (isRp) {
          const r = await fetchWithTimeout(`${base}/health`, { headers: runPodAuthHeaders(t) }, 7000);
          const d = r.ok ? JSON.parse(r.body || '{}') : {};
          workers.push({
            id: t.id, name: t.name, url: base, provider: 'runpod_serverless', has_api_key: Boolean(t.api_key),
            is_active: t.is_active, priority: t.priority, online: r.ok,
            gpu_name: r.ok ? `RunPod Serverless • Ready ${d.workers?.ready || 0} / Run ${d.workers?.running || 0}` : null,
            vram_total: 0, vram_free: 0, running_count: d.jobs?.inProgress || 0, pending_count: d.jobs?.inQueue || 0,
          });
          return;
        }
        const [qRes, sRes] = await Promise.all([fetchWithTimeout(`${base}/queue`, {}, 7000), fetchWithTimeout(`${base}/system_stats`, {}, 7000)]);
        const qData = qRes.ok ? JSON.parse(qRes.body || '{}') : {};
        const sData = sRes.ok ? JSON.parse(sRes.body || '{}') : {};
        const dev = sData.devices?.[0] || null;
        const rList = qData.queue_running || [];
        const pList = qData.queue_pending || [];
        workers.push({
          id: t.id, name: t.name, url: base, provider: 'comfy_tunnel', has_api_key: false,
          is_active: t.is_active, priority: t.priority, online: qRes.ok || sRes.ok,
          gpu_name: dev?.name || null, vram_total: dev?.vram_total || 0, vram_free: dev?.vram_free || 0,
          running_count: rList.length, pending_count: pList.length,
        });
        for (const item of rList) if (Array.isArray(item) && item[1]) { allPids.push(String(item[1])); running.push({ number: item[0] || 0, prompt_id: String(item[1]), tunnel_id: t.id, worker_name: t.name }); }
        for (const item of pList) if (Array.isArray(item) && item[1]) { allPids.push(String(item[1])); pending.push({ number: item[0] || 0, prompt_id: String(item[1]), tunnel_id: t.id, worker_name: t.name }); }
      })
    );

    const metaMap = new Map();
    if (allPids.length) {
      const [mRows] = await pool.query(
        `SELECT g.prompt_id, g.resolution, g.duration, g.credits_used, g.queue_priority, g.prompt, u.id AS user_id, u.name AS user_name, u.email AS user_email, u.plan_type FROM generations g JOIN users u ON u.id = g.user_id WHERE g.prompt_id IN (${allPids.map(() => '?').join(',')})`,
        allPids
      );
      mRows.forEach((m) => metaMap.set(m.prompt_id, m));
    }
    running.forEach((r) => { r.meta = metaMap.get(r.prompt_id) || null; });
    pending.forEach((p) => { p.meta = metaMap.get(p.prompt_id) || null; });
    pending.sort((a, b) => ((a.meta?.queue_priority ?? 3) - (b.meta?.queue_priority ?? 3)) || (a.number - b.number));

    res.json({ ok: true, workers, running, pending });
  },

  async admin_free_vram(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const tid = parseInt(input.tunnel_id || '0', 10) || 0;
    const targets = tid > 0 ? [await getTunnelById(tid)] : await getActiveTunnels();
    let okCount = 0;
    for (const t of targets) {
      if (isRunPodWorker(t)) continue;
      const r = await fetchWithTimeout(`${String(t.url).replace(/\/+$/, '')}/free`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) }, 25000);
      if (r.ok) okCount++;
    }
    if (!okCount) return res.status(502).json({ ok: false, error: 'Gagal membersihkan VRAM GPU.' });
    res.json({ ok: true, message: `VRAM GPU berhasil dibersihkan pada ${okCount} worker.` });
  },

  async admin_cancel_job(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const promptId = String(input.prompt_id || '').trim();
    const jobType = String(input.job_type || 'pending');
    const refund = Number(input.refund || 0) === 1;
    const worker = await getTunnelById(parseInt(input.tunnel_id || '0', 10) || 0);

    if (isRunPodWorker(worker)) {
      if (promptId) await fetchWithTimeout(`${worker.url}/cancel/${encodeURIComponent(promptId)}`, { method: 'POST', headers: runPodAuthHeaders(worker) }, 15000);
    } else if (jobType === 'running') {
      await fetchWithTimeout(`${worker.url}/interrupt`, { method: 'POST' }, 15000);
    } else if (promptId) {
      await fetchWithTimeout(`${worker.url}/queue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: [promptId] }) }, 15000);
    }

    if (promptId) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [gRows] = await conn.query('SELECT * FROM generations WHERE prompt_id = ? FOR UPDATE', [promptId]);
        const gen = gRows[0];
        if (gen && gen.status !== 'cancelled') {
          await conn.query("UPDATE generations SET status = 'cancelled' WHERE id = ?", [gen.id]);
          if (refund && Number(gen.credits_used) > 0) {
            const [uRows] = await conn.query('SELECT credits FROM users WHERE id = ? FOR UPDATE', [gen.user_id]);
            const newBal = Number(uRows[0]?.credits || 0) + Number(gen.credits_used);
            await conn.query('UPDATE users SET credits = ? WHERE id = ?', [newBal, gen.user_id]);
            await conn.query("INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'refund', ?)", [
              gen.user_id, gen.credits_used, newBal, `Refund pembatalan antrean oleh admin (${promptId})`,
            ]);
          }
        }
        await conn.commit();
      } finally {
        conn.release();
      }
    }
    res.json({ ok: true, message: 'Antrean render berhasil dibatalkan.' });
  },

  async admin_clear_queue(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const tid = parseInt(input.tunnel_id || '0', 10) || 0;
    const targets = tid > 0 ? [await getTunnelById(tid)] : await getActiveTunnels();
    for (const t of targets) {
      const base = isRunPodWorker(t) ? normalizeRunPodBaseUrl(t.url) : String(t.url).replace(/\/+$/, '');
      if (isRunPodWorker(t)) await fetchWithTimeout(`${base}/purge-queue`, { method: 'POST', headers: runPodAuthHeaders(t) }, 15000);
      else {
        await fetchWithTimeout(`${base}/queue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clear: true }) }, 15000);
        await fetchWithTimeout(`${base}/interrupt`, { method: 'POST' }, 15000);
      }
    }
    if (tid > 0) await pool.query("UPDATE generations SET status = 'cancelled' WHERE status = 'running' AND tunnel_id = ?", [tid]);
    else await pool.query("UPDATE generations SET status = 'cancelled' WHERE status = 'running'");
    res.json({ ok: true, message: 'Seluruh antrean render telah dibersihkan.' });
  },

  async admin_missions(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const [missions] = await pool.query("SELECT m.*, (SELECT COUNT(*) FROM mission_claims mc WHERE mc.mission_id=m.id AND mc.status='approved') AS total_approved, (SELECT COUNT(*) FROM mission_claims mc WHERE mc.mission_id=m.id AND mc.status='pending') AS total_pending FROM missions m ORDER BY m.sort_order ASC, m.id ASC");
    const [claims] = await pool.query("SELECT mc.id, mc.mission_id, mc.user_id, mc.claim_period, mc.status, mc.proof_text, mc.reward_credits, mc.ip_address, DATE_FORMAT(mc.created_at, '%d/%m %H:%i') AS created_at, m.title AS mission_title, u.name AS user_name, u.email AS user_email FROM mission_claims mc JOIN missions m ON m.id=mc.mission_id JOIN users u ON u.id=mc.user_id ORDER BY FIELD(mc.status,'pending','approved','rejected'), mc.id DESC LIMIT 80");
    res.json({ ok: true, missions_enabled: Number((await getSettings()).missions_enabled ?? 1) === 1, missions, claims });
  },

  async admin_save_mission(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10) || 0;
    const title = String(input.title || '').trim();
    const desc = String(input.description || '').trim();
    if (!title || !desc) return res.status(400).json({ ok: false, error: 'Judul & deskripsi misi wajib diisi.' });
    const types = ['daily_checkin', 'action_generate', 'action_share', 'action_referral', 'action_topup', 'external_link', 'manual_proof'];
    const type = types.includes(input.mission_type) ? input.mission_type : 'external_link';
    const targetCredits = type === 'action_topup' ? Math.max(1, parseInt(input.target_credits || '1', 10)) : 0;
    const reward = Math.max(1, parseInt(input.reward_credits || '1', 10));
    const cd = type === 'daily_checkin' ? Math.max(24, parseInt(input.cooldown_hours || '24', 10)) : type === 'action_topup' ? 0 : Math.max(0, parseInt(input.cooldown_hours || '0', 10));
    const reqApp = type === 'manual_proof' ? 1 : type === 'action_topup' ? 0 : Number(input.require_approval || 0) === 1 ? 1 : 0;
    const active = Number(input.is_active ?? 1) === 1 ? 1 : 0;
    const url = String(input.target_url || '').trim() || null;

    if (id > 0) {
      await pool.query('UPDATE missions SET title=?, description=?, reward_credits=?, target_credits=?, mission_type=?, target_url=?, cooldown_hours=?, require_approval=?, is_active=? WHERE id=?', [title, desc, reward, targetCredits, type, url, cd, reqApp, active, id]);
    } else {
      const code = `ms_${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 20)}_${crypto.randomBytes(3).toString('hex')}`;
      await pool.query('INSERT INTO missions (code, title, description, reward_credits, target_credits, mission_type, target_url, cooldown_hours, require_approval, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 10)', [code, title, desc, reward, targetCredits, type, url, cd, reqApp, active]);
    }
    res.json({ ok: true, message: 'Misi berhasil disimpan.' });
  },

  async admin_toggle_mission(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10);
    const active = Number(input.is_active || 0) === 1 ? 1 : 0;
    if (id <= 0) return res.status(400).json({ ok: false, error: 'ID misi tidak valid.' });
    await pool.query('UPDATE missions SET is_active = ? WHERE id = ?', [active, id]);
    res.json({ ok: true, message: active ? 'Misi diaktifkan.' : 'Misi dinonaktifkan.' });
  },

  async admin_delete_mission(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const id = parseInt(input.id || '0', 10);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'ID misi tidak valid.' });
    await pool.query('DELETE FROM missions WHERE id = ?', [id]);
    res.json({ ok: true });
  },

  async admin_review_claim(req, res, { input, requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const claimId = parseInt(input.claim_id || '0', 10);
    const decision = String(input.decision || '');
    if (claimId <= 0 || !['approved', 'rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Parameter review tidak valid.' });

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT mc.*, m.title AS mission_title FROM mission_claims mc JOIN missions m ON m.id = mc.mission_id WHERE mc.id = ? FOR UPDATE', [claimId]);
      const claim = rows[0];
      if (!claim || claim.status !== 'pending') { await conn.rollback(); return res.status(400).json({ ok: false, error: 'Klaim tidak ditemukan atau sudah diproses.' }); }
      await conn.query('UPDATE mission_claims SET status = ? WHERE id = ?', [decision, claimId]);
      if (decision === 'approved') {
        const reward = Math.max(1, Number(claim.reward_credits));
        const [uRows] = await conn.query('SELECT credits, bonus_credits FROM users WHERE id = ? FOR UPDATE', [claim.user_id]);
        const newBon = Number(uRows[0]?.bonus_credits || 0) + reward;
        const newExp = toMysqlDateTime(new Date(Date.now() + 259200 * 1000));
        await conn.query('UPDATE users SET bonus_credits = ?, bonus_expires_at = ? WHERE id = ?', [newBon, newExp, claim.user_id]);
        await conn.query("INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'admin_adjust', ?)", [
          claim.user_id, reward, Number(uRows[0]?.credits || 0) + newBon, `Hadiah Misi (Disetujui Admin): ${claim.mission_title} (Kredit Bonus 72 jam)`,
        ]);
      }
      await conn.commit();
    } finally {
      conn.release();
    }
    res.json({ ok: true, message: decision === 'approved' ? 'Klaim disetujui & credit ditambahkan.' : 'Klaim ditolak.' });
  },

  async gdrive_oauth_start(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const cfg = await getGoogleDriveConfig();
    if (!cfg.client_id || !cfg.client_secret) {
      return res.redirect(`/admin?tab=system&gdrive_err=${encodeURIComponent('Isi Google Client ID dan Secret terlebih dahulu.')}`);
    }
    const nonce = crypto.randomBytes(12).toString('hex');
    req.session.gdrive_oauth_state = nonce;
    const params = new URLSearchParams({
      client_id: cfg.client_id,
      redirect_uri: `${detectBaseUrl(req)}/api?action=gdrive_oauth_callback`,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/drive.file email',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: nonce,
    });
    req.session.save(() => res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`));
  },

  async gdrive_oauth_callback(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    if (req.query.error) return res.redirect(`/admin?tab=system&gdrive_err=${encodeURIComponent(`OAuth dibatalkan: ${req.query.error}`)}`);
    const stateIn = String(req.query.state || '');
    const stateSv = String(req.session.gdrive_oauth_state || '');
    delete req.session.gdrive_oauth_state;
    if (!stateIn || stateIn !== stateSv) return res.redirect(`/admin?tab=system&gdrive_err=${encodeURIComponent('Sesi OAuth tidak valid.')}`);

    const cfg = await getGoogleDriveConfig();
    const tokResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(req.query.code || ''),
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        redirect_uri: `${detectBaseUrl(req)}/api?action=gdrive_oauth_callback`,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const j = await tokResp.json().catch(() => null);
    if (!tokResp.ok || !j?.access_token) return res.redirect(`/admin?tab=system&gdrive_err=${encodeURIComponent(j?.error_description || 'Gagal menukar kode OAuth.')}`);

    const refreshTok = String(j.refresh_token || cfg.refresh_token || '').trim();
    if (!refreshTok) return res.redirect(`/admin?tab=system&gdrive_err=${encodeURIComponent('Google tidak mengembalikan refresh_token.')}`);

    let email = '';
    const aboutResp = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: `Bearer ${j.access_token}` } });
    if (aboutResp.ok) email = String((await aboutResp.json())?.user?.emailAddress || '');

    for (const [k, v] of [['gdrive_refresh_token', refreshTok], ['gdrive_account_email', email], ['gdrive_enabled', '1'], ['gdrive_delete_local', '1']]) {
      await pool.query('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [k, v]);
    }
    clearGoogleDriveTokenCache();
    res.redirect('/admin?tab=system&gdrive=connected');
  },

  async admin_gdrive_test(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const st = await getSettings();
    const cfg = await getGoogleDriveConfig(st);
    if (!cfg.ready) return res.status(400).json({ ok: false, error: 'Google Drive belum dihubungkan.' });
    const token = await getGoogleDriveAccessToken(st, true);
    if (!token) return res.status(502).json({ ok: false, error: 'Gagal mendapatkan access token Google Drive.' });

    const aboutResp = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress),storageQuota(limit,usage)', { headers: { Authorization: `Bearer ${token}` } });
    if (!aboutResp.ok) return res.status(502).json({ ok: false, error: 'Gagal mengakses Drive API.' });
    const aj = await aboutResp.json();
    const email = aj.user?.emailAddress || cfg.account_email;
    const usageGb = aj.storageQuota?.usage ? (Number(aj.storageQuota.usage) / 1024 ** 3).toFixed(2) : null;
    const limitGb = aj.storageQuota?.limit ? (Number(aj.storageQuota.limit) / 1024 ** 3).toFixed(2) : null;
    const quotaTxt = usageGb && limitGb ? ` (Terpakai ${usageGb} GB / ${limitGb} GB)` : '';
    res.json({ ok: true, email, message: `Google Drive terhubung (${email}${quotaTxt})` });
  },

  async admin_gdrive_disconnect(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    for (const [k, v] of [['gdrive_refresh_token', ''], ['gdrive_account_email', ''], ['gdrive_enabled', '0']]) {
      await pool.query('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [k, v]);
    }
    clearGoogleDriveTokenCache();
    res.json({ ok: true, message: 'Koneksi Google Drive diputuskan.' });
  },

  async admin_gdrive_migrate(req, res, { requireAdminUser }) {
    if (!(await requireAdminUser())) return;
    const cfg = await getGoogleDriveConfig();
    if (!cfg.ready) return res.status(400).json({ ok: false, error: 'Hubungkan Google Drive terlebih dahulu.' });

    let movedVideos = 0;
    let movedThumbs = 0;
    let budget = 5;

    const [vRows] = await pool.query("SELECT id, prompt_id, video_url FROM generations WHERE status='completed' AND gdrive_file_id IS NULL AND video_url LIKE '%action=local_view%' ORDER BY id DESC LIMIT 10");
    for (const v of vRows) {
      if (budget <= 0) break;
      const fn = path.basename(new URL(v.video_url, 'http://localhost').searchParams.get('f') || '');
      const lp = fn ? path.join(env.OUTPUT_VIDEO_DIR, fn) : '';
      if (!lp || !fs.existsSync(lp)) continue;
      const gid = await uploadFileToGoogleDrive(lp, fn, 'video/mp4');
      if (gid) {
        await pool.query('UPDATE generations SET gdrive_file_id=?, video_url=? WHERE id=?', [gid, `api.php?action=gdrive_view&id=${encodeURIComponent(v.prompt_id)}`, v.id]);
        fs.unlinkSync(lp);
        movedVideos++;
        budget--;
      }
    }

    const [tRows] = await pool.query("SELECT id, thumb_path FROM generations WHERE gdrive_thumb_id IS NULL AND thumb_path IS NOT NULL AND thumb_path <> '' ORDER BY id DESC LIMIT 10");
    for (const t of tRows) {
      if (budget <= 0) break;
      const tp = path.basename(t.thumb_path);
      const lp = path.join(env.OUTPUT_THUMB_DIR, tp);
      if (!fs.existsSync(lp)) continue;
      const gid = await uploadFileToGoogleDrive(lp, tp, detectMimeType(lp));
      if (gid) {
        await pool.query('UPDATE generations SET gdrive_thumb_id=?, thumb_path=NULL WHERE id=?', [gid, t.id]);
        fs.unlinkSync(lp);
        movedThumbs++;
        budget--;
      }
    }

    res.json({ ok: true, moved_videos: movedVideos, moved_thumbs: movedThumbs, moved_refs: 0, done: movedVideos + movedThumbs === 0 });
  },
};
