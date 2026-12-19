const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const env = require('../config/env');
const { pool } = require('../config/db');
const {
  getSettings,
  currentUser,
  detectBaseUrl,
  getClientNetworkInfo,
  toMysqlDateTime,
} = require('../services/core');
const { isSameOriginRequest, checkRateLimit } = require('../middleware/security');

const router = express.Router();

function getGoogleRedirectUri(req, settings) {
  const custom = String(settings.google_redirect_uri || env.GOOGLE_REDIRECT_URI || '').trim();
  if (custom) return custom;
  return `${detectBaseUrl(req)}/auth`;
}

function buildSignedGoogleState(secret, refCode = '') {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(8).toString('hex');
  const refB64 = Buffer.from(refCode, 'utf8').toString('base64url');
  const data = `${ts}.${nonce}.${refB64}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('hex');
  return `${data}.${sig}`;
}

function verifySignedGoogleState(state, secret) {
  const parts = String(state || '').split('.');
  if (parts.length !== 4) return { valid: false, ref: '' };
  const [ts, nonce, refB64, sig] = parts;
  if (!/^\d+$/.test(ts) || Math.abs(Math.floor(Date.now() / 1000) - parseInt(ts, 10)) > 900) {
    return { valid: false, ref: '' };
  }
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${nonce}.${refB64}`).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, ref: '' };
  }
  let ref = '';
  if (refB64) {
    try {
      ref = Buffer.from(refB64, 'base64url').toString('utf8').replace(/[^a-zA-Z0-9._-]/g, '');
    } catch {}
  }
  return { valid: true, ref };
}

function setSessionAndRedirect(req, res, userId, dest = '/') {
  req.session.regenerate((err) => {
    if (err) {
      req.session.user_id = userId;
      return req.session.save(() => res.redirect(dest));
    }
    req.session.user_id = userId;
    req.session.save(() => res.redirect(dest));
  });
}

async function handleAuth(req, res) {
  if (req.query.logout !== undefined) {
    return req.session.destroy(() => res.redirect('/auth'));
  }

  if (await currentUser(req)) {
    return res.redirect('/');
  }

  let tab = req.query.tab === 'register' ? 'register' : 'login';
  let error = '';

  const settings = await getSettings();
  const googleEnabled = Number(settings.enable_google_auth ?? 1) === 1;
  const googleCid = String(settings.google_client_id || env.GOOGLE_CLIENT_ID || '').trim();
  const googleSecret = String(settings.google_client_secret || env.GOOGLE_CLIENT_SECRET || '').trim();
  const googleReady = googleEnabled && Boolean(googleCid) && Boolean(googleSecret);

  const rawRef = req.query.ref || req.body?.ref_code || req.cookies?.studioku_ref || '';
  const refCodeIn = String(rawRef).trim().replace(/[^a-zA-Z0-9._-]/g, '');
  if (req.query.ref && refCodeIn) {
    tab = 'register';
    res.cookie('studioku_ref', refCodeIn, { maxAge: 2592000 * 1000, path: '/', sameSite: 'lax' });
  }

  let referrerName = '';
  let referrerId = null;
  if (refCodeIn) {
    try {
      const [rRows] = await pool.query(
        "SELECT id, name, role FROM users WHERE (LOWER(name) = LOWER(?) OR LOWER(referral_code) = LOWER(?)) AND status = 'active' LIMIT 1",
        [refCodeIn, refCodeIn]
      );
      if (rRows[0]) {
        referrerId = Number(rRows[0].id);
        referrerName = rRows[0].role === 'admin' ? 'Administrator' : String(rRows[0].name);
      }
    } catch {}
  }

  if (req.query.google_login !== undefined) {
    if (!googleEnabled) {
      error = 'Login & pendaftaran dengan Gmail sedang dinonaktifkan oleh admin.';
    } else if (!googleCid || !googleSecret) {
      error = 'Login dengan Gmail belum dikonfigurasi oleh admin (Client ID / Secret kosong).';
    } else {
      const stateTok = buildSignedGoogleState(googleSecret, refCodeIn);
      req.session.google_oauth_state = stateTok;
      if (refCodeIn) req.session.google_oauth_ref = refCodeIn;
      res.cookie('studioku_gstate', stateTok, { maxAge: 900 * 1000, path: '/', httpOnly: true, sameSite: 'lax' });

      const redirectUri = getGoogleRedirectUri(req, settings);
      const params = new URLSearchParams({
        client_id: googleCid,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state: stateTok,
        prompt: 'select_account',
        access_type: 'online',
      });
      return req.session.save(() => res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`));
    }
  }

  const isGoogleCallback =
    req.query.google_callback !== undefined ||
    (req.query.code !== undefined && req.query.state !== undefined) ||
    (req.query.error !== undefined && req.query.state !== undefined);

  if (isGoogleCallback) {
    try {
      if (!googleReady) throw new Error('Login dengan Gmail sedang tidak tersedia (Client ID / Secret belum diatur).');
      if (req.query.error) {
        const gErrCode = String(req.query.error).trim();
        throw new Error(gErrCode === 'access_denied' ? 'Login Gmail dibatalkan.' : `Login Gmail gagal (${gErrCode}).`);
      }

      const cbCode = String(req.query.code || '').trim();
      const cbState = String(req.query.state || '').trim();
      const sessState = String(req.session.google_oauth_state || '');
      const cookState = String(req.cookies?.studioku_gstate || '');
      delete req.session.google_oauth_state;
      res.clearCookie('studioku_gstate', { path: '/' });

      const signedCheck = cbState ? verifySignedGoogleState(cbState, googleSecret) : { valid: false, ref: '' };
      const safeEq = (a, b) => a && b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
      const stateOk = Boolean(cbCode && cbState) && (safeEq(sessState, cbState) || safeEq(cookState, cbState) || signedCheck.valid);
      if (!stateOk) throw new Error('Sesi autentikasi Google tidak valid atau kedaluwarsa. Silakan coba lagi.');

      const redirectUri = getGoogleRedirectUri(req, settings);
      const tokResp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: cbCode,
          client_id: googleCid,
          client_secret: googleSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });
      const tokData = await tokResp.json().catch(() => ({}));
      const accessToken = String(tokData.access_token || '').trim();
      const idToken = String(tokData.id_token || '').trim();

      if (!tokResp.ok || (!accessToken && !idToken)) {
        const detail = tokData.error_description || tokData.error || '';
        throw new Error(`Gagal menukar token Google${detail ? `: ${detail}` : '. Periksa Redirect URI & Client Secret di Admin.'}`);
      }

      let gSub = '';
      let gEmail = '';
      if (accessToken) {
        const infoResp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        });
        const gUser = await infoResp.json().catch(() => null);
        if (infoResp.ok && gUser) {
          gSub = String(gUser.sub || '').trim();
          gEmail = String(gUser.email || '').trim().toLowerCase();
        }
      }
      if ((!gSub || !gEmail) && idToken) {
        const parts = idToken.split('.');
        if (parts.length >= 2) {
          const jwtData = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (!gSub) gSub = String(jwtData.sub || '').trim();
          if (!gEmail) gEmail = String(jwtData.email || '').trim().toLowerCase();
        }
      }

      if (!gSub || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gEmail)) {
        throw new Error('Gagal mengambil informasi akun Gmail dari Google.');
      }

      const [uRows] = await pool.query(
        'SELECT * FROM users WHERE google_id = ? OR LOWER(email) = LOWER(?) LIMIT 1',
        [gSub, gEmail]
      );
      const existing = uRows[0];
      if (existing) {
        if ((existing.status || 'active') !== 'active') {
          throw new Error('Akun Anda sedang dinonaktifkan oleh admin.');
        }
        if (!existing.google_id) {
          await pool.query('UPDATE users SET google_id = ? WHERE id = ?', [gSub, existing.id]);
        }
        return setSessionAndRedirect(req, res, Number(existing.id), '/');
      }

      let baseUser = gEmail.split('@')[0].replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[._-]+|[._-]+$/g, '');
      if (baseUser.length < 3) baseUser = `user_${crypto.randomBytes(3).toString('hex').slice(0, 5)}`;
      baseUser = baseUser.slice(0, 22);
      let finalUser = baseUser;
      for (let i = 0; i < 15; i++) {
        const [chk] = await pool.query('SELECT id FROM users WHERE LOWER(name) = LOWER(?) LIMIT 1', [finalUser]);
        if (chk.length === 0) break;
        finalUser = `${baseUser.slice(0, 22)}_${crypto.randomInt(100, 9999)}`;
      }

      const gRefCode = signedCheck.ref || String(req.session.google_oauth_ref || refCodeIn).trim();
      delete req.session.google_oauth_ref;
      let gRefId = referrerId;
      if (!gRefId && gRefCode) {
        const [rChk] = await pool.query(
          "SELECT id FROM users WHERE (LOWER(name) = LOWER(?) OR LOWER(referral_code) = LOWER(?)) AND status = 'active' LIMIT 1",
          [gRefCode, gRefCode]
        );
        if (rChk[0]) gRefId = Number(rChk[0].id);
      }

      const freeCr = Math.max(0, parseInt(settings.signup_free_credits || '0', 10));
      const net = getClientNetworkInfo(req);
      const allIps = net.all_ips.length ? net.all_ips : [net.primary_ip];
      let cookieTok = String(req.cookies?.studioku_dev_id || '').replace(/[^a-fA-F0-9_-]/g, '');
      if (!cookieTok) {
        cookieTok = crypto.randomBytes(16).toString('hex');
        res.cookie('studioku_dev_id', cookieTok, { maxAge: 31536000 * 1000, path: '/', httpOnly: true, sameSite: 'lax' });
      }
      const deviceHash = crypto
        .createHash('sha256')
        .update(`${req.headers['user-agent'] || ''}|${req.headers['accept-language'] || ''}`)
        .digest('hex');

      let grantCredits = 0;
      if (freeCr > 0 && !net.is_proxy) {
        const ph = allIps.map(() => '?').join(',');
        const [bChk] = await pool.query(
          `SELECT id FROM free_credit_claims WHERE ip_address IN (${ph}) OR device_hash = ? OR (cookie_token <> '' AND cookie_token = ?) LIMIT 1`,
          [...allIps, deviceHash, cookieTok]
        );
        if (bChk.length === 0) grantCredits = freeCr;
      }

      const randPassHash = await bcrypt.hash(crypto.randomBytes(20).toString('hex'), 10);
      const bonusExpAt = grantCredits > 0 ? toMysqlDateTime(new Date(Date.now() + 259200 * 1000)) : null;

      const conn = await pool.getConnection();
      let newUid;
      try {
        await conn.beginTransaction();
        const [ins] = await conn.query(
          "INSERT INTO users (name, email, google_id, password_hash, role, credits, bonus_credits, bonus_expires_at, status, reg_ip, device_hash, referral_code, referred_by) VALUES (?, ?, ?, ?, 'member', 0, ?, ?, 'active', ?, ?, ?, ?)",
          [finalUser, gEmail, gSub, randPassHash, grantCredits, bonusExpAt, net.primary_ip, deviceHash, finalUser.slice(0, 32), gRefId]
        );
        newUid = Number(ins.insertId);
        if (grantCredits > 0) {
          await conn
            .query('INSERT INTO free_credit_claims (user_id, ip_address, forwarded_ip, device_hash, cookie_token) VALUES (?, ?, ?, ?, ?)', [
              newUid,
              net.primary_ip,
              net.forwarded_ip,
              deviceHash,
              cookieTok,
            ])
            .catch(() => {});
          await conn.query(
            "INSERT INTO credit_logs (user_id, change_amount, balance_after, type, note) VALUES (?, ?, ?, 'admin_adjust', ?)",
            [newUid, grantCredits, grantCredits, 'Bonus pendaftaran akun baru via Gmail (Kredit Bonus 72 jam)']
          );
        }
        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        throw txErr;
      } finally {
        conn.release();
      }

      return setSessionAndRedirect(req, res, newUid, '/');
    } catch (gErr) {
      error = gErr.message || 'Autentikasi Google gagal.';
    }
  }

  if (req.method === 'POST') {
    const mode = String(req.body?.mode || 'login');
    const identifier = String(req.body?.identifier || req.body?.email || '').trim();
    const pass = String(req.body?.password || '');
    const loginIp = getClientNetworkInfo(req).primary_ip;

    if (!isSameOriginRequest(req)) {
      error = 'Permintaan login lintas origin ditolak demi keamanan.';
    } else if (mode === 'register') {
      tab = 'register';
      error = 'Pendaftaran anggota baru hanya dapat dilakukan menggunakan akun Gmail / Google.';
    } else if (!checkRateLimit(`auth_login_${loginIp}`, 12, 300)) {
      tab = 'login';
      error = 'Terlalu banyak percobaan login gagal. Silakan tunggu 5 menit sebelum mencoba lagi.';
    } else {
      tab = 'login';
      try {
        const [rows] = await pool.query(
          'SELECT id, password_hash, status FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?) LIMIT 1',
          [identifier, identifier]
        );
        const u = rows[0];
        const normalizedHash = u ? String(u.password_hash || '').replace(/^\$2y\$/, '$2a$') : '';
        const passOk = u && normalizedHash ? await bcrypt.compare(pass, normalizedHash) : false;

        if (!passOk) {
          error = 'Username/email atau password salah.';
        } else if (u.status !== 'active') {
          error = 'Akun Anda sedang dinonaktifkan oleh admin.';
        } else {
          return setSessionAndRedirect(req, res, Number(u.id), '/');
        }
      } catch {
        error = 'Koneksi database gagal. Pastikan .env sudah diisi dan database.sql sudah di-import.';
      }
    }
  }

  return res.render('auth', {
    appName: env.APP_NAME,
    tab,
    error,
    googleEnabled,
    googleReady,
    refCodeIn,
    referrerName,
    identifierValue: String(req.body?.identifier || req.body?.email || ''),
  });
}

router.all('/auth', handleAuth);
router.all('/auth.php', handleAuth);

module.exports = router;
