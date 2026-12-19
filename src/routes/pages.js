const express = require('express');
const fs = require('fs');
const path = require('path');
const env = require('../config/env');
const { pool } = require('../config/db');
const { getSettings, currentUser, detectBaseUrl } = require('../services/core');
const { getAdsConfig } = require('../services/adsEngine');

const router = express.Router();

function buildUserViewVars(user, settings) {
  const isGuest = !user;
  const isAdmin = !isGuest && user.role === 'admin';
  const userName = isGuest ? 'Tamu' : String(user.name || '');
  return {
    appName: env.APP_NAME,
    user,
    isGuest,
    userName,
    isAdmin,
    displayHandle: isGuest ? 'Tamu' : isAdmin ? 'Administrator' : `@${userName}`,
    avatarInitial: isGuest ? 'G' : isAdmin ? 'AD' : userName.slice(0, 1).toUpperCase(),
    avatarUrl: isGuest ? '' : String(user.avatar_url || ''),
    isPro: !isGuest && Boolean(user.is_pro),
    isBasicUp: !isGuest && Boolean(user.is_basic),
    effectiveTier: isGuest ? 'free' : String(user.effective_tier || 'free'),
    initMaxDur: isGuest ? 5 : Number(user.max_duration || 5),
    missionsEnabled: Number(settings.missions_enabled ?? 1) === 1,
    currentYear: new Date().getFullYear(),
  };
}

async function renderIndex(req, res) {
  const user = await currentUser(req);
  const settings = await getSettings();
  const ads = await getAdsConfig(user, false);
  res.render('index', { ...buildUserViewVars(user, settings), ads });
}
router.get(['/', '/index', '/index.php'], renderIndex);

async function renderGallery(req, res) {
  const user = await currentUser(req);
  if (!user) return res.redirect('/auth');
  const settings = await getSettings();
  const ads = await getAdsConfig(user, false);
  res.render('gallery', { ...buildUserViewVars(user, settings), ads });
}
router.get(['/gallery', '/gallery.php'], renderGallery);

async function renderShare(req, res) {
  const user = await currentUser(req);
  const settings = await getSettings();
  const token = String(req.query.id || req.query.token || '').trim().replace(/[^a-fA-F0-9]/g, '');
  const shareEnabled = Number(settings.enable_public_share ?? 1) === 1;

  let item = null;
  if (token && shareEnabled) {
    try {
      const [rows] = await pool.query(
        `SELECT g.prompt_id, g.prompt, g.resolution, g.duration, g.share_token, g.video_url,
                g.thumb_path, g.gdrive_file_id, g.gdrive_thumb_id,
                DATE_FORMAT(g.created_at, '%d %b %Y %H:%i') AS created_at,
                CASE WHEN u.role = 'admin' THEN 'Administrator' ELSE COALESCE(u.name, 'Creator') END AS creator_name,
                u.referral_code AS creator_ref
         FROM generations g
         LEFT JOIN users u ON u.id = g.user_id
         WHERE g.share_token = ? AND g.video_url IS NOT NULL LIMIT 1`,
        [token]
      );
      item = rows[0] || null;
    } catch {
      item = null;
    }
  }

  const gdReqShare = Number(settings.gdrive_enabled || 0) === 1 && String(settings.gdrive_refresh_token || '').trim() !== '';
  const drivePendingShare = Boolean(item && gdReqShare && !item.gdrive_file_id);
  if (drivePendingShare) item = null;

  const baseUrl = detectBaseUrl(req);
  const shareUrl = `${baseUrl}/share?id=${encodeURIComponent(token)}`;
  const videoSrc = `api.php?action=public_video&token=${encodeURIComponent(token)}`;
  const isImage = item ? Number(item.duration ?? 5) <= 0.01 : false;
  const refSlug = String(item?.creator_ref || '');
  const ctaHref = `auth.php?tab=register${refSlug ? `&ref=${encodeURIComponent(refSlug)}` : ''}`;
  const remixHref = item?.prompt_id ? `index.php?use_template=${encodeURIComponent(item.prompt_id)}` : 'index.php';
  const hasLocalThumb = Boolean(item?.thumb_path && fs.existsSync(path.join(env.OUTPUT_THUMB_DIR, path.basename(item.thumb_path))));
  const hasThumb = Boolean(item && (item.gdrive_thumb_id || hasLocalThumb));
  const thumbRel = hasThumb ? `api.php?action=public_thumb&token=${encodeURIComponent(token)}` : '';
  const thumbAbs = hasThumb ? `${baseUrl}/${thumbRel}` : '';
  const resDisplay = item
    ? String(item.resolution || '480').toUpperCase() === '4K'
      ? '4K'
      : `${item.resolution || '480'}p`
    : '';
  const ads = await getAdsConfig(user, true);

  res.render('share', {
    appName: env.APP_NAME,
    item,
    drivePendingShare,
    shareUrl,
    videoSrc,
    isImage,
    ctaHref,
    remixHref,
    ogDesc: `Tonton video hasil AI di ${env.APP_NAME}`,
    hasThumb,
    thumbRel,
    thumbAbs,
    resDisplay,
    ads,
  });
}
router.get(['/share', '/share.php'], renderShare);

async function renderLegal(viewName, req, res) {
  const user = await currentUser(req);
  const ads = await getAdsConfig(user, true);
  res.render(viewName, {
    appName: env.APP_NAME,
    backHref: user ? 'index.php' : 'auth.php',
    updatedId: '23 November 2026',
    updatedEn: 'November 23, 2026',
    currentYear: new Date().getFullYear(),
    ads,
  });
}
router.get(['/privacy', '/privacy.php'], (req, res) => renderLegal('privacy', req, res));
router.get(['/tos', '/tos.php'], (req, res) => renderLegal('tos', req, res));

async function renderWallet(req, res) {
  const user = await currentUser(req);
  if (!user) return res.redirect('/auth');

  const reqTab = String(req.query.tab || 'topup');
  if (reqTab === 'pro' || reqTab === 'referral') {
    return res.redirect(`/account?tab=${encodeURIComponent(reqTab)}`);
  }
  if (reqTab === 'missions') {
    return res.redirect('/?view=missions');
  }

  const settings = await getSettings();
  const vars = buildUserViewVars(user, settings);
  let initTab = ['topup', 'missions'].includes(reqTab) ? reqTab : 'topup';
  if (initTab === 'missions' && !vars.missionsEnabled) initTab = 'topup';

  res.render('wallet', { ...vars, initTab });
}
router.get(['/wallet', '/wallet.php'], renderWallet);

async function renderAccount(req, res) {
  const user = await currentUser(req);
  if (!user) return res.redirect('/auth');

  const settings = await getSettings();
  const vars = buildUserViewVars(user, settings);
  const reqTab = String(req.query.tab || 'profile');
  const initTab = ['profile', 'pro', 'referral', 'prompt_lib'].includes(reqTab) ? reqTab : 'profile';
  const ads = await getAdsConfig(user, false);

  res.render('account', {
    ...vars,
    userEmail: String(user.email || ''),
    initTab,
    ads,
  });
}
router.get(['/account', '/account.php'], renderAccount);

async function renderAdmin(req, res) {
  const user = await currentUser(req);
  if (!user) return res.redirect('/auth');
  if (user.role !== 'admin') return res.redirect('/');

  const settings = await getSettings();
  const baseUrl = detectBaseUrl(req);
  const googleAutoUri = `${baseUrl}/auth`;
  const googleRedirectUri = String(settings.google_redirect_uri || env.GOOGLE_REDIRECT_URI || '').trim() || googleAutoUri;

  res.render('admin', {
    ...buildUserViewVars(user, settings),
    displayHandle: 'Administrator',
    avatarInitial: 'AD',
    effectiveTier: String(user.effective_tier || 'pro'),
    midtransWebhookUrl: `${baseUrl}/webhook/midtrans`,
    gdriveRedirectUri: `${baseUrl}/api?action=gdrive_oauth_callback`,
    googleAutoUri,
    googleRedirectUri,
  });
}
router.get(['/admin', '/admin.php'], renderAdmin);

module.exports = router;
