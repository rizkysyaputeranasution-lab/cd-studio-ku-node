const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const env = require('../../config/env');
const { pool } = require('../../config/db');
const {
  getSettings,
  calculateGenerateCredits,
  getUserEffectiveTier,
  getUserMaxDuration,
  currentUser,
  detectBaseUrl,
  isRunPodWorker,
  getTunnelById,
  toMysqlDateTime,
} = require('../../services/core');
const {
  runPodAuthHeaders,
  fetchWithTimeout,
  pickLeastBusyTunnel,
  buildPatchedWorkflow,
  estimateRenderSeconds,
  autoFreeWorkerMemory,
  extractMediaFromNode,
  extractRunPodVideoData,
} = require('../../services/workflow');
const {
  getGoogleDriveConfig,
  uploadBufferToGoogleDrive,
  streamRemoteVideoDirectlyToGoogleDrive,
  downloadGoogleDriveFileToTemp,
  deleteGoogleDriveFile,
  streamGoogleDriveFile,
} = require('../../services/gdrive');
const {
  ensureLocalStorageDirs,
  detectMimeType,
  downloadRemoteToLocal,
  unlinkLocalThumb,
  unlinkLocalMediaFromUrl,
  serveLocalMediaFile,
} = require('../../services/media');
const { checkRateLimit } = require('../../middleware/security');

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const activeDownloads = new Set();

function detectImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return null;
}

module.exports = {
  async upload(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`upload_ref_${user.id}`, 30, 60)) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak unggahan gambar. Tunggu sebentar.' });
    }

    const file = (req.files || []).find((f) => f.fieldname === 'image');
    if (!file || !file.buffer) return res.status(400).json({ ok: false, error: 'File gambar gagal diunggah.' });
    if (file.size > env.MAX_UPLOAD_BYTES) return res.status(400).json({ ok: false, error: 'Ukuran gambar melebihi batas 20 MB.' });

    const mime = detectImageMime(file.buffer);
    if (!mime || !MIME_TO_EXT[mime]) {
      return res.status(400).json({ ok: false, error: 'Format gambar harus JPG, PNG, WEBP, atau GIF.' });
    }

    ensureLocalStorageDirs();
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const localRefName = `u${user.id}_${stamp}_${crypto.randomBytes(4).toString('hex')}.${MIME_TO_EXT[mime]}`;
    const gdCfg = await getGoogleDriveConfig();

    if (gdCfg.enabled) {
      if (!gdCfg.ready) {
        return res.status(503).json({ ok: false, error: 'Google Drive aktif tetapi akun belum terhubung di Panel Admin.' });
      }
      const driveId = await uploadBufferToGoogleDrive(file.buffer, localRefName, mime);
      if (!driveId) {
        return res.status(502).json({ ok: false, error: 'Gagal mengunggah gambar referensi ke Google Drive.' });
      }
      await pool.query(
        'INSERT INTO user_refs (user_id, filename, gdrive_file_id, mime_type, size_bytes) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE gdrive_file_id=VALUES(gdrive_file_id), mime_type=VALUES(mime_type), size_bytes=VALUES(size_bytes)',
        [user.id, localRefName, driveId, mime, file.size]
      );
      return res.json({
        ok: true,
        name: localRefName,
        local_ref: localRefName,
        gdrive: true,
        url: `api.php?action=gdrive_ref&f=${encodeURIComponent(localRefName)}`,
      });
    }

    fs.writeFileSync(path.join(env.REF_UPLOAD_DIR, localRefName), file.buffer);
    res.json({
      ok: true,
      name: localRefName,
      local_ref: localRefName,
      url: `api.php?action=local_view&kind=ref&f=${encodeURIComponent(localRefName)}`,
    });
  },

  async list_refs(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    ensureLocalStorageDirs();
    const byName = new Map();

    try {
      const [rows] = await pool.query(
        "SELECT filename, size_bytes, UNIX_TIMESTAMP(created_at) AS mtime, DATE_FORMAT(created_at, '%d/%m %H:%i') AS date_fmt FROM user_refs WHERE user_id = ? AND gdrive_file_id IS NOT NULL ORDER BY id DESC LIMIT 200",
        [user.id]
      );
      for (const r of rows) {
        byName.set(r.filename, {
          name: r.filename,
          url: `api.php?action=gdrive_ref&f=${encodeURIComponent(r.filename)}`,
          mtime: Number(r.mtime || 0),
          date: r.date_fmt || '',
          size_kb: Math.max(1, Math.round(Number(r.size_bytes || 0) / 1024)),
          gdrive: true,
        });
      }
    } catch {}

    const prefix = `u${user.id}_`;
    for (const fn of fs.readdirSync(env.REF_UPLOAD_DIR)) {
      if (!fn.startsWith(prefix) || byName.has(fn)) continue;
      const full = path.join(env.REF_UPLOAD_DIR, fn);
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const d = new Date(stat.mtimeMs);
      const pad = (n) => String(n).padStart(2, '0');
      byName.set(fn, {
        name: fn,
        url: `api.php?action=local_view&kind=ref&f=${encodeURIComponent(fn)}`,
        mtime: Math.floor(stat.mtimeMs / 1000),
        date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
        size_kb: Math.max(1, Math.round(stat.size / 1024)),
      });
    }

    const items = [...byName.values()].sort((a, b) => b.mtime - a.mtime).slice(0, 200);
    res.json({ ok: true, items });
  },

  async delete_ref(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const fname = path.basename(String(input.name || req.query.name || '').trim());
    if (!fname || !fname.startsWith(`u${user.id}_`)) {
      return res.status(400).json({ ok: false, error: 'File referensi tidak valid.' });
    }
    const [rows] = await pool.query('SELECT gdrive_file_id FROM user_refs WHERE filename = ? AND user_id = ? LIMIT 1', [fname, user.id]);
    if (rows[0]?.gdrive_file_id) await deleteGoogleDriveFile(rows[0].gdrive_file_id);
    await pool.query('DELETE FROM user_refs WHERE filename = ? AND user_id = ?', [fname, user.id]);

    const full = path.join(env.REF_UPLOAD_DIR, fname);
    if (fs.existsSync(full)) fs.unlinkSync(full);
    res.json({ ok: true });
  },

  async generate(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
    if (!checkRateLimit(`gen_${user.id}`, 20, 60)) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak permintaan generate. Coba lagi sebentar lagi.' });
    }

    const settings = await getSettings();
    if (Number(settings.enable_generate_global ?? 1) !== 1) {
      return res.status(503).json({ ok: false, error: 'Layanan generate video sedang dinonaktifkan sementara oleh admin.' });
    }
    const promptCheck = String(input.prompt || '').trim();
    if (!promptCheck) return res.status(400).json({ ok: false, error: 'Prompt wajib diisi terlebih dahulu.' });

    const resolution = ['480', '720', '1080'].includes(String(input.resolution || '480')) ? String(input.resolution) : '480';
    if (Number(settings[`enable_res_${resolution}`] ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: `Generate resolusi ${resolution}p sedang dinonaktifkan oleh admin.` });
    }

    const mediaType = input.media_type === 'image' ? 'image' : 'video';
    if (mediaType === 'video' && Number(settings.enable_mode_video ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: 'Mode Generate Video sedang dinonaktifkan oleh admin.' });
    }
    if (mediaType === 'image' && Number(settings.enable_mode_image ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: 'Mode Generate Gambar sedang dinonaktifkan oleh admin.' });
    }

    const duration = mediaType === 'image' ? 0 : Math.max(2, Math.min(30, parseFloat(input.duration ?? 5) || 5));
    const useAdvanced = mediaType === 'image' ? false : Number(input.use_advanced || 0) === 1;
    const enableAudio = mediaType === 'image' ? false : input.enable_audio === undefined || Number(input.enable_audio) === 1;

    const tier = await getUserEffectiveTier(user, settings);
    const isPro = tier === 'pro';
    const isBasicUp = tier === 'basic' || isPro;
    const maxDur = getUserMaxDuration(tier, settings);
    const basicMinCr = Math.max(1, Number(settings.basic_min_topup_credits || 100));
    const proPriceFmt = 'Rp ' + Math.max(1000, Number(settings.pro_monthly_price || 100000)).toLocaleString('id-ID');

    if (resolution === '720' && !isBasicUp) {
      return res.status(403).json({ ok: false, basic_required: true, error: `Resolusi 720p khusus Member BASIC (min top-up ${basicMinCr} Credit) atau PRO.` });
    }
    if (resolution === '1080' && !isPro) {
      return res.status(403).json({ ok: false, pro_required: true, error: `Resolusi 1080p hanya untuk Member PRO (${proPriceFmt}/bulan).` });
    }
    if (useAdvanced && Number(settings.enable_advanced_features ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: 'Fitur Lanjutan sedang dinonaktifkan oleh admin.' });
    }
    if (useAdvanced && !isPro) {
      return res.status(403).json({ ok: false, pro_required: true, error: `Fitur Lanjutan hanya untuk Member PRO (${proPriceFmt}/bulan).` });
    }
    if (mediaType !== 'image' && duration > maxDur) {
      return res.status(403).json({
        ok: false,
        [tier === 'free' ? 'basic_required' : 'pro_required']: true,
        error: `Durasi maksimal untuk tier ${tier.toUpperCase()} adalah ${maxDur} detik.`,
      });
    }

    const wfInput = { ...input, media_type: mediaType, duration, enable_audio: enableAudio ? 1 : 0 };
    if (Number(settings.enable_noise_seed ?? 1) !== 1) delete wfInput.seed;
    if (!useAdvanced) {
      delete wfInput.steps;
      delete wfInput.sampler;
      delete wfInput.lora1_strength;
      delete wfInput.lora2_strength;
      delete wfInput.lora3_strength;
    }

    const cost =
      mediaType === 'image'
        ? Math.max(1, Number(settings[`rate_${resolution}`] || 1))
        : calculateGenerateCredits(resolution, duration, settings);

    let bonusUsed = 0;
    let mainUsed = 0;
    let newMainBal = 0;
    let newBonusBal = 0;
    let newBonusExp = null;
    let newBalance = 0;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [uRows] = await conn.query('SELECT credits, bonus_credits, bonus_expires_at FROM users WHERE id = ? FOR UPDATE', [user.id]);
      const uRow = uRows[0] || {};
      const curMain = Number(uRow.credits || 0);
      let curBonus = Number(uRow.bonus_credits || 0);
      let curBExp = uRow.bonus_expires_at || null;
      if (curBonus > 0 && curBExp && new Date(curBExp).getTime() <= Date.now()) {
        curBonus = 0;
        curBExp = null;
      }
      const totalAvail = curMain + curBonus;
      if (totalAvail < cost) {
        await conn.rollback();
        return res.status(402).json({
          ok: false,
          insufficient: true,
          required_credits: cost,
          current_credits: totalAvail,
          error: `Saldo credit tidak mencukupi. Butuh ${cost} credit, saldo Anda ${totalAvail} credit.`,
        });
      }

      bonusUsed = Math.min(curBonus, cost);
      mainUsed = cost - bonusUsed;
      newMainBal = curMain - mainUsed;
      newBonusBal = curBonus - bonusUsed;
      newBonusExp = newBonusBal > 0 ? curBExp : null;
      newBalance = newMainBal + newBonusBal;

      await conn.query('UPDATE users SET credits = ?, bonus_credits = ?, bonus_expires_at = ? WHERE id = ?', [
        newMainBal,
        newBonusBal,
        newBonusExp,
        user.id,
      ]);
      const srcParts = [];
      if (bonusUsed > 0) srcParts.push(`Bonus: ${bonusUsed}`);
      if (mainUsed > 0) srcParts.push(`Utama: ${mainUsed}`);
      await conn.query(
        "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'generate', ?)",
        [user.id, -cost, newBalance, `Generate ${mediaType === 'image' ? 'Gambar' : 'Video'} ${resolution}p (${duration}s)${useAdvanced ? ' + Fitur Lanjutan' : ''} [${srcParts.join(', ')}]`]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const chosen = await pickLeastBusyTunnel();
    const tunnel = chosen.url;
    const isRunPod = isRunPodWorker(chosen);

    let rawRefs = [];
    if (input.local_refs) {
      const parsed = Array.isArray(input.local_refs) ? input.local_refs : JSON.parse(String(input.local_refs || '[]'));
      if (Array.isArray(parsed)) rawRefs = parsed.slice(0, Number(settings.enable_multi_ref ?? 1) === 1 ? 5 : 1);
    }
    if (!rawRefs.length) {
      const single = String(input.local_ref || input.image || '').trim();
      if (single) rawRefs = [single];
    }

    const uploadedRefs = [];
    const rpImages = [];
    let localRef = '';

    for (const refItem of rawRefs) {
      const rf = path.basename(String(refItem || '').trim());
      if (!rf) continue;
      if (rf.startsWith(`u${user.id}_`)) {
        let refFullPath = path.join(env.REF_UPLOAD_DIR, rf);
        let tempDriveRef = null;
        if (!fs.existsSync(refFullPath)) {
          const [rRows] = await pool.query('SELECT gdrive_file_id FROM user_refs WHERE filename = ? AND user_id = ? LIMIT 1', [rf, user.id]);
          if (rRows[0]?.gdrive_file_id) {
            tempDriveRef = await downloadGoogleDriveFileToTemp(rRows[0].gdrive_file_id, path.extname(rf).replace('.', '') || 'jpg');
            if (tempDriveRef) refFullPath = tempDriveRef;
          }
        }
        if (fs.existsSync(refFullPath)) {
          if (!localRef) localRef = rf;
          const bin = fs.readFileSync(refFullPath);
          if (isRunPod) {
            rpImages.push({ name: rf, image: bin.toString('base64') });
            uploadedRefs.push(rf);
          } else {
            const fd = new FormData();
            fd.append('image', new Blob([bin], { type: detectMimeType(refFullPath) }), rf);
            fd.append('overwrite', 'true');
            const upRes = await fetchWithTimeout(`${tunnel}/upload/image`, { method: 'POST', body: fd }, 30000);
            let upName = rf;
            try {
              const j = JSON.parse(upRes.body);
              if (j?.name) upName = j.name;
            } catch {}
            uploadedRefs.push(upName);
          }
        }
        if (tempDriveRef && fs.existsSync(tempDriveRef)) fs.unlinkSync(tempDriveRef);
      } else {
        uploadedRefs.push(rf);
      }
    }

    if (uploadedRefs.length) {
      wfInput.images = uploadedRefs;
      wfInput.image = uploadedRefs[0];
    }

    const wf = buildPatchedWorkflow(wfInput);
    const queuePriority = tier === 'pro' ? 1 : tier === 'basic' ? 2 : 3;
    const fifoSeq = Math.floor(Date.now() / 10) % 900000000;
    const comfyNumber = queuePriority === 1 ? -2000000000 + fifoSeq : queuePriority === 2 ? -1000000000 + fifoSeq : fifoSeq;

    let apiRes;
    let data = null;
    if (isRunPod) {
      const rpBody = { input: { workflow: wf, queue_priority: queuePriority, tier } };
      if (rpImages.length) rpBody.input.images = rpImages;
      apiRes = await fetchWithTimeout(`${tunnel}/run`, { method: 'POST', headers: runPodAuthHeaders(chosen), body: JSON.stringify(rpBody) }, 60000);
      try { data = JSON.parse(apiRes.body); } catch {}
      if (data?.id && !data.prompt_id) data.prompt_id = String(data.id);
    } else {
      const clientId = `studioku_${crypto.randomBytes(5).toString('hex')}`;
      apiRes = await fetchWithTimeout(
        `${tunnel}/prompt`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: wf, client_id: clientId, number: comfyNumber }),
        },
        60000
      );
      try { data = JSON.parse(apiRes.body); } catch {}
    }

    if (!apiRes.ok || !data?.prompt_id) {
      const rConn = await pool.getConnection();
      let refMain = 0;
      let refBon = 0;
      let refExp = null;
      let refundBal = 0;
      try {
        await rConn.beginTransaction();
        const [rRows] = await rConn.query('SELECT credits, bonus_credits, bonus_expires_at FROM users WHERE id = ? FOR UPDATE', [user.id]);
        refMain = Number(rRows[0]?.credits || 0) + mainUsed;
        refBon = Number(rRows[0]?.bonus_credits || 0) + bonusUsed;
        refExp = rRows[0]?.bonus_expires_at || (bonusUsed > 0 ? newBonusExp || toMysqlDateTime(new Date(Date.now() + 259200 * 1000)) : null);
        refundBal = refMain + refBon;
        await rConn.query('UPDATE users SET credits = ?, bonus_credits = ?, bonus_expires_at = ? WHERE id = ?', [refMain, refBon, refExp, user.id]);
        await rConn.query(
          "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'refund', ?)",
          [user.id, cost, refundBal, 'Refund otomatis (gagal kirim ke server render)']
        );
        await rConn.commit();
      } finally {
        rConn.release();
      }
      return res.status(502).json({
        ok: false,
        new_balance: refundBal,
        credits: refMain,
        bonus_credits: refBon,
        total_credits: refundBal,
        bonus_expires_ts: refExp ? Math.floor(new Date(refExp).getTime() / 1000) : 0,
        error: `${apiRes.error || `Server render menolak (HTTP ${apiRes.code})`} — ${cost} credit dikembalikan otomatis.`,
      });
    }

    const promptId = String(data.prompt_id);
    const outW = Number(wf['106']?.inputs?.width || 480);
    const outH = Number(wf['106']?.inputs?.height || 864);
    const outSteps = Number(wf['86']?.inputs?.value || 8);
    const outSeed = Number(wf['6']?.inputs?.noise_seed || 0);

    await pool.query(
      "INSERT INTO generations (user_id, prompt_id, tunnel_id, prompt, resolution, width, height, duration, steps, seed, credits_used, bonus_credits_used, queue_priority, ref_image_path, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')",
      [user.id, promptId, Number(chosen.id) || null, promptCheck, resolution, outW, outH, duration, outSteps, outSeed, cost, bonusUsed, queuePriority, localRef || null]
    );

    res.json({
      ok: true,
      prompt_id: promptId,
      credits_used: cost,
      new_balance: newBalance,
      credits: newMainBal,
      bonus_credits: newBonusBal,
      total_credits: newBalance,
      bonus_expires_ts: newBonusExp ? Math.floor(new Date(newBonusExp).getTime() / 1000) : 0,
      seed: outSeed,
      estimated_total_sec: estimateRenderSeconds(resolution, duration, outSteps, 0, Math.max(1, uploadedRefs.length)),
    });
  },

  async active_job(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const [rows] = await pool.query(
      "SELECT prompt_id, resolution, duration, steps, credits_used, UNIX_TIMESTAMP(created_at) AS started_ts FROM generations WHERE user_id = ? AND status = 'running' AND created_at >= NOW() - INTERVAL 2 HOUR ORDER BY id DESC LIMIT 1",
      [user.id]
    );
    const job = rows[0] || null;
    if (job) {
      job.estimated_total_sec = estimateRenderSeconds(job.resolution, job.duration, job.steps, 0, 1);
    }
    res.json({ ok: true, job });
  },

  async history(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const promptId = String(req.query.prompt_id || '').trim();
    if (!promptId) return res.status(400).json({ ok: false, error: 'prompt_id wajib diisi.' });

    const [gRows] = await pool.query(
      'SELECT tunnel_id, status, video_url, grid_url, resolution, duration, steps FROM generations WHERE prompt_id = ? AND user_id = ? LIMIT 1',
      [promptId, user.id]
    );
    const gRow = gRows[0];
    if (gRow?.status === 'completed' && gRow.video_url) {
      return res.json({ ok: true, status: 'completed', video_url: gRow.video_url, grid_url: gRow.grid_url });
    }
    if (gRow && ['cancelled', 'failed'].includes(gRow.status)) {
      return res.json({ ok: true, status: gRow.status });
    }

    const jobMeta = {
      resolution: gRow?.resolution || '480',
      duration: Number(gRow?.duration ?? 10),
      steps: Number(gRow?.steps ?? 8),
    };
    const tidVal = Number(gRow?.tunnel_id || 0);
    const workerRow = await getTunnelById(tidVal);
    const tunnel = workerRow.url;

    if (isRunPodWorker(workerRow)) {
      const rpRes = await fetchWithTimeout(`${tunnel}/status/${encodeURIComponent(promptId)}`, { headers: runPodAuthHeaders(workerRow) }, 25000);
      if (!rpRes.ok) return res.status(502).json({ ok: false, error: rpRes.error || `HTTP ${rpRes.code}` });
      const rpData = JSON.parse(rpRes.body || '{}');
      const rpStat = String(rpData.status || 'IN_QUEUE').toUpperCase();

      if (rpStat === 'IN_QUEUE' || rpStat === 'IN_PROGRESS') {
        const qPos = rpStat === 'IN_QUEUE' ? 1 : 0;
        return res.json({
          ok: true,
          status: 'running',
          phase: rpStat === 'IN_QUEUE' ? 'queued' : 'processing',
          queue_position: qPos,
          queue_total: qPos,
          estimated_total_sec: estimateRenderSeconds(jobMeta.resolution, jobMeta.duration, jobMeta.steps, qPos, 1),
          meta: jobMeta,
        });
      }
      if (['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(rpStat)) {
        const dbSt = rpStat === 'CANCELLED' ? 'cancelled' : 'failed';
        await pool.query("UPDATE generations SET status = ? WHERE prompt_id = ? AND user_id = ? AND status = 'running'", [dbSt, promptId, user.id]);
        return res.json({ ok: true, status: dbSt });
      }
      if (rpStat === 'COMPLETED') {
        const vidObj = extractRunPodVideoData(rpData.output);
        if (!vidObj) {
          await pool.query("UPDATE generations SET status = 'failed' WHERE prompt_id = ? AND user_id = ? AND status = 'running'", [promptId, user.id]);
          return res.json({ ok: true, status: 'completed_no_video' });
        }
        const safePid = promptId.replace(/[^a-zA-Z0-9_-]/g, '');
        const localVFile = `u${user.id}_${safePid}.${vidObj.ext || 'mp4'}`;
        const gdCfg = await getGoogleDriveConfig();

        if (gdCfg.enabled) {
          if (!gdCfg.ready) return res.status(503).json({ ok: false, error: 'Google Drive aktif tetapi belum terhubung.' });
          const gdriveId =
            vidObj.mode === 'url'
              ? await streamRemoteVideoDirectlyToGoogleDrive(vidObj.data, localVFile, 'video/mp4')
              : await uploadBufferToGoogleDrive(Buffer.from(String(vidObj.data).replace(/^data:[^;]+;base64,/i, ''), 'base64'), localVFile, 'video/mp4');
          if (!gdriveId) return res.status(502).json({ ok: false, error: 'Gagal menyimpan video ke Google Drive.' });
          const finalUrl = `api.php?action=gdrive_view&id=${encodeURIComponent(promptId)}`;
          await pool.query("UPDATE generations SET video_url=?, grid_url=NULL, gdrive_file_id=?, thumb_path=NULL, status='completed' WHERE prompt_id=? AND user_id=?", [
            finalUrl, gdriveId, promptId, user.id,
          ]);
          return res.json({ ok: true, status: 'completed', video_url: finalUrl, grid_url: null, gdrive_saved: true });
        }

        ensureLocalStorageDirs();
        const localVPath = path.join(env.OUTPUT_VIDEO_DIR, localVFile);
        let savedOk = false;
        if (vidObj.mode === 'url') {
          savedOk = await downloadRemoteToLocal(vidObj.data, localVPath);
        } else {
          const bin = Buffer.from(String(vidObj.data).replace(/^data:[^;]+;base64,/i, ''), 'base64');
          if (bin.length > 500) { fs.writeFileSync(localVPath, bin); savedOk = true; }
        }
        if (!savedOk) return res.status(502).json({ ok: false, error: 'Gagal menyimpan file video hasil render.' });
        const finalUrl = `api.php?action=local_view&f=${encodeURIComponent(localVFile)}`;
        await pool.query("UPDATE generations SET video_url=?, grid_url=NULL, status='completed' WHERE prompt_id=? AND user_id=?", [finalUrl, promptId, user.id]);
        return res.json({ ok: true, status: 'completed', video_url: finalUrl, grid_url: null });
      }
      return res.json({ ok: true, status: 'running', phase: 'processing', meta: jobMeta });
    }

    const histRes = await fetchWithTimeout(`${tunnel}/history/${encodeURIComponent(promptId)}`, {}, 20000);
    if (!histRes.ok) return res.status(502).json({ ok: false, error: histRes.error || `HTTP ${histRes.code}` });
    const histData = JSON.parse(histRes.body || '{}');
    const job = histData?.[promptId];

    if (job?.status?.status_str?.toLowerCase() === 'error') {
      await pool.query("UPDATE generations SET status = 'failed' WHERE prompt_id = ? AND user_id = ? AND status = 'running'", [promptId, user.id]);
      autoFreeWorkerMemory(tunnel).catch(() => {});
      return res.json({ ok: true, status: 'failed' });
    }

    if (!job?.outputs) {
      let phase = 'processing';
      let queuePos = 0;
      let qTotal = 0;
      const qRes = await fetchWithTimeout(`${tunnel}/queue`, {}, 5000);
      if (qRes.ok) {
        const qData = JSON.parse(qRes.body || '{}');
        const qRun = Array.isArray(qData.queue_running) ? qData.queue_running : [];
        const qPend = Array.isArray(qData.queue_pending) ? qData.queue_pending : [];
        qTotal = qPend.length;
        if (!qRun.some((r) => Array.isArray(r) && String(r[1]) === promptId)) {
          const idx = qPend.findIndex((p) => Array.isArray(p) && String(p[1]) === promptId);
          if (idx >= 0) { phase = 'queued'; queuePos = idx + 1; }
        }
      }
      return res.json({
        ok: true,
        status: 'running',
        phase,
        queue_position: queuePos,
        queue_total: qTotal,
        estimated_total_sec: estimateRenderSeconds(jobMeta.resolution, jobMeta.duration, jobMeta.steps, phase === 'queued' ? queuePos : 0, 1),
        meta: jobMeta,
      });
    }

    const outputs = job.outputs;
    const isImageJob = jobMeta.duration <= 0.01;
    let videoItem = isImageJob ? extractMediaFromNode(outputs['94_102']) : extractMediaFromNode(outputs['83']);
    const thumbItem = isImageJob ? null : extractMediaFromNode(outputs['94_102']);
    if (!videoItem) {
      for (const [nid, nout] of Object.entries(outputs)) {
        if (!isImageJob && (nid === '115' || nid === '94_102')) continue;
        const found = extractMediaFromNode(nout);
        if (found) { videoItem = found; break; }
      }
    }
    if (!videoItem) {
      await pool.query("UPDATE generations SET status = 'failed' WHERE prompt_id = ? AND user_id = ? AND status = 'running'", [promptId, user.id]);
      autoFreeWorkerMemory(tunnel).catch(() => {});
      return res.json({ ok: true, status: 'completed_no_video' });
    }

    const safePid = promptId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (activeDownloads.has(safePid)) {
      return res.json({ ok: true, status: 'running', phase: 'saving', meta: jobMeta });
    }

    const vName = String(videoItem.filename || '');
    const vSub = String(videoItem.subfolder || '');
    const vType = String(videoItem.type || 'output');
    const vExt = path.extname(vName).replace('.', '').toLowerCase() || (isImageJob ? 'png' : 'mp4');
    const vMime = detectMimeType(`file.${vExt}`);
    const remoteV = `${tunnel}/view?filename=${encodeURIComponent(vName)}&subfolder=${encodeURIComponent(vSub)}&type=${encodeURIComponent(vType)}`;
    const proxyVideoUrl = `api.php?action=view&filename=${encodeURIComponent(vName)}&subfolder=${encodeURIComponent(vSub)}&type=${encodeURIComponent(vType)}${tidVal > 0 ? `&tid=${tidVal}` : ''}&pid=${encodeURIComponent(promptId)}`;

    const gdCfg = await getGoogleDriveConfig();
    await pool.query("UPDATE generations SET video_url = ?, grid_url = NULL, status = 'completed' WHERE prompt_id = ? AND user_id = ?", [
      proxyVideoUrl, promptId, user.id,
    ]);

    res.json({
      ok: true,
      status: 'completed',
      video_url: proxyVideoUrl,
      grid_url: null,
      background: true,
      drive_pending: gdCfg.enabled && gdCfg.ready,
      memory_freed: true,
    });

    activeDownloads.add(safePid);
    setImmediate(async () => {
      try {
        const localVFile = `u${user.id}_${safePid}.${vExt}`;
        const remoteT = thumbItem?.filename
          ? `${tunnel}/view?filename=${encodeURIComponent(thumbItem.filename)}&subfolder=${encodeURIComponent(thumbItem.subfolder || '')}&type=${encodeURIComponent(thumbItem.type || 'output')}`
          : '';
        const tExt = thumbItem?.filename ? path.extname(thumbItem.filename).replace('.', '').toLowerCase() || 'png' : 'png';
        const tMime = detectMimeType(`file.${tExt}`);

        if (gdCfg.enabled && gdCfg.ready) {
          const gdriveId = await streamRemoteVideoDirectlyToGoogleDrive(remoteV, localVFile, vMime);
          let gdriveThumbId = isImageJob ? gdriveId : null;
          if (gdriveId && !isImageJob && remoteT) {
            gdriveThumbId = await streamRemoteVideoDirectlyToGoogleDrive(remoteT, `u${user.id}_${safePid}_thumb.${tExt}`, tMime);
          }
          if (gdriveId) {
            const finalUrl = `api.php?action=gdrive_view&id=${encodeURIComponent(promptId)}`;
            await pool.query(
              'UPDATE generations SET video_url=?, gdrive_file_id=?, gdrive_thumb_id=COALESCE(?, gdrive_thumb_id), thumb_path=NULL WHERE prompt_id=? AND user_id=?',
              [finalUrl, gdriveId, gdriveThumbId, promptId, user.id]
            );
          }
        } else if (!gdCfg.enabled) {
          ensureLocalStorageDirs();
          const localVPath = path.join(env.OUTPUT_VIDEO_DIR, localVFile);
          if (await downloadRemoteToLocal(remoteV, localVPath)) {
            let thumbFile = null;
            if (remoteT) {
              const cand = `u${user.id}_${safePid}.${tExt}`;
              if (await downloadRemoteToLocal(remoteT, path.join(env.OUTPUT_THUMB_DIR, cand))) thumbFile = cand;
            }
            const finalUrl = `api.php?action=local_view&f=${encodeURIComponent(localVFile)}`;
            await pool.query('UPDATE generations SET video_url=?, thumb_path=COALESCE(?, thumb_path) WHERE prompt_id=? AND user_id=?', [
              finalUrl, thumbFile, promptId, user.id,
            ]);
          }
        }
      } catch (bgErr) {
        console.error('[Background Media Transfer]', bgErr.message);
      } finally {
        activeDownloads.delete(safePid);
        await autoFreeWorkerMemory(tunnel).catch(() => {});
      }
    });
  },

  async gdrive_view(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const pid = String(req.query.id || '').trim();
    if (!pid) return res.status(400).send('ID required');
    const [rows] = await pool.query('SELECT user_id, gdrive_file_id, is_gallery_template, duration FROM generations WHERE prompt_id = ? LIMIT 1', [pid]);
    const row = rows[0];
    if (!row?.gdrive_file_id) return res.status(404).send('Media tidak ditemukan di Google Drive');
    if (Number(row.user_id) !== user.id && user.role !== 'admin' && Number(row.is_gallery_template) !== 1) {
      return res.status(403).send('Forbidden');
    }
    const safeName = `studioku_${pid.replace(/[^a-zA-Z0-9_-]/g, '')}${Number(row.duration) <= 0.01 ? '.png' : '.mp4'}`;
    await streamGoogleDriveFile(req, res, row.gdrive_file_id, safeName, req.query.download === '1');
  },

  async gdrive_thumb(req, res) {
    const user = await currentUser(req);
    const pid = String(req.query.id || '').trim();
    if (!pid) return res.status(400).send('ID required');
    const [rows] = await pool.query('SELECT user_id, gdrive_thumb_id, is_gallery_template FROM generations WHERE prompt_id = ? LIMIT 1', [pid]);
    const row = rows[0];
    if (!row?.gdrive_thumb_id) return res.status(404).send('Thumbnail tidak ditemukan');
    const isPublic = Number(row.is_gallery_template) === 1;
    if (!isPublic && (!user || (Number(row.user_id) !== user.id && user.role !== 'admin'))) {
      return res.status(user ? 403 : 401).send('Forbidden');
    }
    await streamGoogleDriveFile(req, res, row.gdrive_thumb_id, 'thumb.png', false);
  },

  async gdrive_ref(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const fname = path.basename(String(req.query.f || '').trim());
    if (!fname) return res.status(400).send('Filename required');
    if (user.role !== 'admin' && !fname.startsWith(`u${user.id}_`)) return res.status(403).send('Forbidden');
    const [rows] = await pool.query('SELECT gdrive_file_id FROM user_refs WHERE filename = ? LIMIT 1', [fname]);
    if (rows[0]?.gdrive_file_id) return streamGoogleDriveFile(req, res, rows[0].gdrive_file_id, fname, false);
    const localPath = path.join(env.REF_UPLOAD_DIR, fname);
    if (fs.existsSync(localPath)) return serveLocalMediaFile(req, res, localPath, false);
    res.status(404).send('Referensi tidak ditemukan');
  },

  async local_view(req, res) {
    const user = await currentUser(req);
    const fname = path.basename(String(req.query.f || ''));
    const kind = String(req.query.kind || 'video');
    const download = req.query.download === '1';
    if (!fname) return res.status(400).send('Filename required');
    if (!user && kind !== 'thumb') return res.status(401).send('Unauthorized');

    if (!user || (user.role !== 'admin' && !fname.startsWith(`u${user.id}_`))) {
      let isPublic = false;
      if (kind === 'thumb') {
        const [r] = await pool.query("SELECT id FROM generations WHERE is_gallery_template=1 AND status='completed' AND thumb_path=? LIMIT 1", [fname]);
        isPublic = r.length > 0;
      } else if (kind === 'video') {
        const [r] = await pool.query("SELECT id FROM generations WHERE is_gallery_template=1 AND status='completed' AND (video_url LIKE ? OR video_url LIKE ?) LIMIT 1", [
          `%f=${encodeURIComponent(fname)}%`, `%f=${fname}%`,
        ]);
        isPublic = r.length > 0;
      }
      if (!isPublic) return res.status(403).send('Akses ditolak');
    }

    const baseDir = kind === 'ref' ? env.REF_UPLOAD_DIR : kind === 'thumb' ? env.OUTPUT_THUMB_DIR : env.OUTPUT_VIDEO_DIR;
    const localPath = path.join(baseDir, fname);
    if (fs.existsSync(localPath)) return serveLocalMediaFile(req, res, localPath, download);

    if (kind === 'ref') {
      const [r] = await pool.query('SELECT gdrive_file_id FROM user_refs WHERE filename = ? LIMIT 1', [fname]);
      if (r[0]?.gdrive_file_id) return streamGoogleDriveFile(req, res, r[0].gdrive_file_id, fname, download);
    } else {
      const m = fname.match(/^u\d+_([a-zA-Z0-9_-]+)\.[a-z0-9]+$/i);
      if (m) {
        const col = kind === 'thumb' ? 'gdrive_thumb_id' : 'gdrive_file_id';
        const [r] = await pool.query(`SELECT ${col} AS gid FROM generations WHERE prompt_id = ? LIMIT 1`, [m[1]]);
        if (r[0]?.gid) return streamGoogleDriveFile(req, res, r[0].gid, fname, download);
      }
    }
    res.status(404).send('File tidak ditemukan');
  },

  async view(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const filename = String(req.query.filename || '');
    if (!filename) return res.status(400).send('Filename required');
    const download = req.query.download === '1';
    const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');

    let tid = parseInt(req.query.tid || '0', 10) || 0;
    const pid = String(req.query.pid || '').trim();
    if (pid) {
      const [rows] = await pool.query('SELECT user_id, prompt_id, tunnel_id, gdrive_file_id FROM generations WHERE prompt_id = ? LIMIT 1', [pid]);
      if (rows[0]?.gdrive_file_id) return streamGoogleDriveFile(req, res, rows[0].gdrive_file_id, safeName, download);
      if (rows[0]?.tunnel_id && !tid) tid = Number(rows[0].tunnel_id);
    }

    const tunnel = (await getTunnelById(tid)).url;
    const remoteUrl = `${tunnel}/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(String(req.query.subfolder || ''))}&type=${encodeURIComponent(String(req.query.type || 'output'))}`;
    const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; STUDIO-KU/2.0)' };
    if (!download && req.headers.range) headers.Range = req.headers.range;

    const upstream = await fetch(remoteUrl, { headers });
    res.status(upstream.status);
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safeName}"`);
    for (const h of ['content-type', 'content-length', 'content-range']) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
    else res.end();
  },

  async interrupt(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const pid = String(input.prompt_id || '').trim();
    let tid = 0;
    if (pid) {
      const [r] = await pool.query('SELECT tunnel_id FROM generations WHERE prompt_id = ? AND user_id = ? LIMIT 1', [pid, user.id]);
      tid = Number(r[0]?.tunnel_id || 0);
    }
    const worker = await getTunnelById(tid);
    const apiRes = isRunPodWorker(worker)
      ? pid ? await fetchWithTimeout(`${worker.url}/cancel/${encodeURIComponent(pid)}`, { method: 'POST', headers: runPodAuthHeaders(worker) }, 15000) : { ok: true }
      : await fetchWithTimeout(`${worker.url}/interrupt`, { method: 'POST' }, 15000);
    if (pid) {
      await pool.query("UPDATE generations SET status = 'cancelled' WHERE prompt_id = ? AND user_id = ? AND status = 'running'", [pid, user.id]);
    }
    res.json({ ok: apiRes.ok });
  },

  async list_gallery(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const gdCfg = await getGoogleDriveConfig();
    const requireDrive = gdCfg.enabled && gdCfg.ready;

    const [rows] = await pool.query(
      "SELECT prompt_id AS id, prompt, resolution, width, height, duration, steps, seed, credits_used, thumb_path, gdrive_file_id, gdrive_thumb_id, video_url AS src, DATE_FORMAT(created_at, '%d/%m %H:%i') AS createdAt, UNIX_TIMESTAMP(created_at) AS ts FROM generations WHERE user_id = ? AND status = 'completed' AND video_url IS NOT NULL ORDER BY id DESC",
      [user.id]
    );
    const items = rows.map((r) => {
      const drivePending = requireDrive && !r.gdrive_file_id;
      const tp = path.basename(String(r.thumb_path || '').trim());
      let thumbUrl = '';
      if (r.gdrive_thumb_id) thumbUrl = `api.php?action=gdrive_thumb&id=${encodeURIComponent(r.id)}`;
      else if (!drivePending && tp && fs.existsSync(path.join(env.OUTPUT_THUMB_DIR, tp))) thumbUrl = `api.php?action=local_view&kind=thumb&f=${encodeURIComponent(tp)}`;
      return { ...r, src: drivePending ? '' : r.src, drive_pending: drivePending, thumbUrl, thumb_path: undefined, gdrive_file_id: undefined, gdrive_thumb_id: undefined };
    });
    res.json({ ok: true, items });
  },

  async save_thumb(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const pid = String(input.id || input.prompt_id || '').trim();
    const data = String(input.thumb || '').trim();
    if (!pid || !data) return res.status(400).json({ ok: false, error: 'ID dan data thumbnail wajib diisi.' });

    const sql = user.role === 'admin'
      ? 'SELECT id, user_id, prompt_id FROM generations WHERE prompt_id = ? LIMIT 1'
      : 'SELECT id, user_id, prompt_id FROM generations WHERE prompt_id = ? AND user_id = ? LIMIT 1';
    const [rows] = await pool.query(sql, user.role === 'admin' ? [pid] : [pid, user.id]);
    const gen = rows[0];
    if (!gen) return res.status(404).json({ ok: false, error: 'Render tidak ditemukan.' });

    const m = data.match(/^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i);
    if (!m) return res.status(400).json({ ok: false, error: 'Format thumbnail tidak valid.' });
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    const bin = Buffer.from(m[2], 'base64');
    if (bin.length < 200 || bin.length > 1572864 || !detectImageMime(bin)) {
      return res.status(400).json({ ok: false, error: 'Data gambar thumbnail tidak valid.' });
    }

    const safePid = gen.prompt_id.replace(/[^a-zA-Z0-9_-]/g, '');
    const gdCfg = await getGoogleDriveConfig();
    if (gdCfg.enabled) {
      if (!gdCfg.ready) return res.status(503).json({ ok: false, error: 'Google Drive belum terhubung.' });
      const gdThumbId = await uploadBufferToGoogleDrive(bin, `u${gen.user_id}_${safePid}_thumb.${ext}`, detectMimeType(`f.${ext}`));
      if (!gdThumbId) return res.status(502).json({ ok: false, error: 'Gagal menyimpan thumbnail ke Google Drive.' });
      await pool.query('UPDATE generations SET gdrive_thumb_id = ?, thumb_path = NULL WHERE id = ?', [gdThumbId, gen.id]);
      return res.json({ ok: true, gdrive: true, thumbUrl: `api.php?action=gdrive_thumb&id=${encodeURIComponent(gen.prompt_id)}` });
    }

    ensureLocalStorageDirs();
    const thumbFile = `u${gen.user_id}_${safePid}.${ext}`;
    fs.writeFileSync(path.join(env.OUTPUT_THUMB_DIR, thumbFile), bin);
    await pool.query('UPDATE generations SET thumb_path = ? WHERE id = ?', [thumbFile, gen.id]);
    res.json({ ok: true, thumbUrl: `api.php?action=local_view&kind=thumb&f=${encodeURIComponent(thumbFile)}` });
  },

  async delete_gallery(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const itemId = String(input.id || req.query.id || '').trim();
    if (!itemId) return res.status(400).json({ ok: false, error: 'ID wajib diisi.' });
    const [rows] = await pool.query('SELECT video_url, grid_url, thumb_path, gdrive_file_id, gdrive_thumb_id FROM generations WHERE prompt_id = ? AND user_id = ? LIMIT 1', [itemId, user.id]);
    if (rows[0]) {
      unlinkLocalMediaFromUrl(rows[0].video_url);
      unlinkLocalMediaFromUrl(rows[0].grid_url);
      unlinkLocalThumb(rows[0].thumb_path);
      if (rows[0].gdrive_file_id) await deleteGoogleDriveFile(rows[0].gdrive_file_id);
      if (rows[0].gdrive_thumb_id) await deleteGoogleDriveFile(rows[0].gdrive_thumb_id);
    }
    await pool.query('DELETE FROM generations WHERE prompt_id = ? AND user_id = ?', [itemId, user.id]);
    res.json({ ok: true });
  },

  async clear_gallery(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const [rows] = await pool.query('SELECT video_url, grid_url, thumb_path, gdrive_file_id, gdrive_thumb_id FROM generations WHERE user_id = ?', [user.id]);
    for (const r of rows) {
      unlinkLocalMediaFromUrl(r.video_url);
      unlinkLocalMediaFromUrl(r.grid_url);
      unlinkLocalThumb(r.thumb_path);
      if (r.gdrive_file_id) await deleteGoogleDriveFile(r.gdrive_file_id);
      if (r.gdrive_thumb_id) await deleteGoogleDriveFile(r.gdrive_thumb_id);
    }
    await pool.query('DELETE FROM generations WHERE user_id = ?', [user.id]);
    res.json({ ok: true });
  },

  async toggle_share(req, res, { input, requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    if (Number((await getSettings()).enable_public_share ?? 1) !== 1) {
      return res.status(403).json({ ok: false, error: 'Fitur bagikan link publik sedang dinonaktifkan.' });
    }
    const itemId = String(input.id || req.query.id || '').trim();
    if (!itemId) return res.status(400).json({ ok: false, error: 'ID video wajib diisi.' });
    const [rows] = await pool.query('SELECT id, share_token, gdrive_file_id FROM generations WHERE prompt_id = ? AND user_id = ? LIMIT 1', [itemId, user.id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ ok: false, error: 'Video tidak ditemukan.' });

    if (Number(input.revoke || 0) === 1) {
      await pool.query('UPDATE generations SET share_token = NULL WHERE id = ?', [row.id]);
      return res.json({ ok: true, shared: false, share_url: '' });
    }
    const gdCfg = await getGoogleDriveConfig();
    if (gdCfg.enabled && gdCfg.ready && !row.gdrive_file_id) {
      return res.status(425).json({ ok: false, error: 'Video sedang diunggah ke Google Drive. Tunggu hingga selesai.' });
    }
    let token = String(row.share_token || '').trim();
    if (!token) {
      token = crypto.randomBytes(8).toString('hex');
      await pool.query('UPDATE generations SET share_token = ? WHERE id = ?', [token, row.id]);
    }
    res.json({ ok: true, shared: true, share_token: token, share_url: `${detectBaseUrl(req)}/share?id=${encodeURIComponent(token)}` });
  },

  async public_video(req, res) {
    if (Number((await getSettings()).enable_public_share ?? 1) !== 1) return res.status(403).send('Disabled');
    const token = String(req.query.token || '').replace(/[^a-fA-F0-9]/g, '');
    if (!token) return res.status(400).send('Token required');
    const [rows] = await pool.query('SELECT video_url, gdrive_file_id, duration FROM generations WHERE share_token = ? AND video_url IS NOT NULL LIMIT 1', [token]);
    const row = rows[0];
    if (!row) return res.status(404).send('Media tidak ditemukan');
    const download = req.query.download === '1';
    if (row.gdrive_file_id) {
      return streamGoogleDriveFile(req, res, row.gdrive_file_id, `studioku_${token}${Number(row.duration) <= 0.01 ? '.png' : '.mp4'}`, download);
    }
    const parsed = new URL(row.video_url, 'http://localhost');
    const fname = path.basename(parsed.searchParams.get('f') || '');
    if (fname) return serveLocalMediaFile(req, res, path.join(env.OUTPUT_VIDEO_DIR, fname), download);
    res.status(404).send('File tidak tersedia');
  },

  async public_thumb(req, res) {
    if (Number((await getSettings()).enable_public_share ?? 1) !== 1) return res.status(403).send('Disabled');
    const token = String(req.query.token || req.query.id || '').replace(/[^a-fA-F0-9]/g, '');
    if (!token) return res.status(400).send('Token required');
    const [rows] = await pool.query('SELECT thumb_path, gdrive_thumb_id FROM generations WHERE share_token = ? LIMIT 1', [token]);
    const row = rows[0];
    if (!row) return res.status(404).send('Thumbnail tidak ditemukan');
    if (row.gdrive_thumb_id) return streamGoogleDriveFile(req, res, row.gdrive_thumb_id, 'thumb.png', false);
    const tp = path.basename(String(row.thumb_path || '').trim());
    if (tp) return serveLocalMediaFile(req, res, path.join(env.OUTPUT_THUMB_DIR, tp), false);
    res.status(404).send('Thumbnail tidak ditemukan');
  },

  async public_gallery(req, res) {
    const viewer = await currentUser(req);
    const isGuest = !viewer;
    const [rows] = await pool.query(
      "SELECT prompt_id AS id, gallery_title, prompt, resolution, width, height, duration, steps, thumb_path, gdrive_thumb_id, video_url AS src, gallery_uses, DATE_FORMAT(COALESCE(gallery_published_at, created_at), '%d/%m/%Y') AS published_at FROM generations WHERE is_gallery_template = 1 AND status = 'completed' AND video_url IS NOT NULL ORDER BY COALESCE(gallery_published_at, created_at) DESC, id DESC"
    );
    const items = rows.map((r, i) => {
      const tp = path.basename(String(r.thumb_path || '').trim());
      let thumbUrl = '';
      if (r.gdrive_thumb_id) thumbUrl = `api.php?action=gdrive_thumb&id=${encodeURIComponent(r.id)}`;
      else if (tp && fs.existsSync(path.join(env.OUTPUT_THUMB_DIR, tp))) thumbUrl = `api.php?action=local_view&kind=thumb&f=${encodeURIComponent(tp)}`;
      const title = String(r.gallery_title || '').trim() || String(r.prompt || '').slice(0, 55) || 'Template Prompt';
      return {
        id: r.id,
        title: isGuest ? `Template Prompt #${i + 1}` : title,
        prompt: isGuest ? '' : r.prompt,
        resolution: r.resolution || '480',
        width: Number(r.width || 480),
        height: Number(r.height || 864),
        duration: Number(r.duration || 5),
        steps: Number(r.steps || 8),
        src: isGuest ? '' : r.src,
        thumbUrl,
        uses: Number(r.gallery_uses || 0),
        published_at: r.published_at || '',
        guest_locked: isGuest,
      };
    });
    res.json({ ok: true, guest: isGuest, items });
  },

  async get_prompt_template(req, res, { requireAuthUser }) {
    const user = await requireAuthUser();
    if (!user) return;
    const pid = String(req.query.id || '').trim();
    if (!pid) return res.status(400).json({ ok: false, error: 'ID template wajib diisi.' });
    const [rows] = await pool.query(
      'SELECT prompt_id AS id, user_id, gallery_title, prompt, resolution, width, height, duration, steps, seed, is_gallery_template, share_token FROM generations WHERE prompt_id = ? LIMIT 1',
      [pid]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ ok: false, error: 'Template tidak ditemukan.' });
    const isPublic = Number(row.is_gallery_template) === 1;
    if (user.role !== 'admin' && Number(row.user_id) !== user.id && !isPublic && !row.share_token) {
      return res.status(403).json({ ok: false, error: 'Anda tidak memiliki izin menggunakan prompt ini.' });
    }
    if (isPublic && user.role !== 'admin') {
      await pool.query('UPDATE generations SET gallery_uses = gallery_uses + 1 WHERE prompt_id = ?', [pid]).catch(() => {});
    }
    res.json({ ok: true, template: { ...row, is_gallery_template: isPublic ? 1 : 0 } });
  },

  async use_gallery_template(req, res, { input, requireAuthUser }) {
    if (!(await requireAuthUser())) return;
    const pid = String(input.id || '').trim();
    if (pid) await pool.query('UPDATE generations SET gallery_uses = gallery_uses + 1 WHERE prompt_id = ? AND is_gallery_template = 1', [pid]).catch(() => {});
    res.json({ ok: true });
  },
};
