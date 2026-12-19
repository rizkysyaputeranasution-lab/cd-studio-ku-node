const { getSettings, getUserEffectiveTier } = require('./core');

const isHttpUrl = (val) => /^https?:\/\//i.test(String(val || '').trim());

async function getAdsConfig(user, allowGuestAds = false) {
  if (user) {
    if (user.role === 'admin' || user.is_pro || user.is_basic) return null;
    const tier = String(user.effective_tier || (await getUserEffectiveTier(user))).toLowerCase();
    if (tier !== 'free') return null;
  } else if (!allowGuestAds) {
    return null;
  }

  const st = await getSettings();
  if (Number(st.ads_enabled || 0) !== 1) return null;

  const clamp = (val, min, max, def) => {
    const n = parseInt(val ?? def, 10);
    return Number.isNaN(n) ? def : Math.max(min, Math.min(max, n));
  };

  const popupOn = Number(st.ads_popup_enabled ?? 1) === 1;
  const popupTitle = String(st.ads_popup_title || 'Sponsor').trim() || 'Sponsor';
  const popupImage = isHttpUrl(st.ads_popup_image) ? String(st.ads_popup_image).trim() : '';
  const popupHtml = String(st.ads_popup_html || '').trim();
  const popupUrl = isHttpUrl(st.ads_popup_url) ? String(st.ads_popup_url).trim() : '';

  const redirOn = Number(st.ads_redirect_enabled || 0) === 1;
  const redirUrl = isHttpUrl(st.ads_redirect_url) ? String(st.ads_redirect_url).trim() : '';
  const redirTrigger = ['click', 'generate', 'both'].includes(st.ads_redirect_trigger)
    ? st.ads_redirect_trigger
    : 'click';

  const topOn = Number(st.ads_banner_top_enabled || 0) === 1;
  const topHtml = String(st.ads_banner_top_html || '').trim();
  const botOn = Number(st.ads_banner_bottom_enabled || 0) === 1;
  const botHtml = String(st.ads_banner_bottom_html || '').trim();

  const scriptOn = Number(st.ads_custom_script_enabled || 0) === 1;
  const scriptCode = String(st.ads_custom_script_code || '').trim();

  return {
    popupOn,
    popupTitle,
    popupImage,
    popupHtml,
    popupUrl,
    popupDelayMs: clamp(st.ads_popup_delay_sec, 0, 120, 5) * 1000,
    popupCooldownMs: clamp(st.ads_popup_cooldown_min, 0, 1440, 15) * 60000,
    hasPopupContent: popupOn && Boolean(popupImage || popupHtml || popupUrl),
    redirUrl: redirOn && redirUrl ? redirUrl : '',
    redirTrigger,
    redirCooldownMs: clamp(st.ads_redirect_cooldown_min, 0, 1440, 10) * 60000,
    topOn: topOn && Boolean(topHtml),
    topHtml,
    botOn: botOn && Boolean(botHtml),
    botHtml,
    scriptOn: scriptOn && Boolean(scriptCode),
    scriptCode,
  };
}

module.exports = { getAdsConfig };
