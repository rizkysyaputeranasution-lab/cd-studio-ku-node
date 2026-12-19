const crypto = require('crypto');

function isHttpsRequest(req) {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || xfProto === 'https' || req.protocol === 'https';
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

function isSameOriginRequest(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return true;
  const hostOnly = host.replace(/:\d+$/, '');

  const origin = String(req.headers.origin || '').trim();
  if (origin && origin.toLowerCase() !== 'null') {
    try {
      const oHost = new URL(origin).hostname.toLowerCase();
      return oHost !== '' && oHost === hostOnly;
    } catch {
      return false;
    }
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const rHost = new URL(referer).hostname.toLowerCase();
      return rHost !== '' && rHost === hostOnly;
    } catch {
      return false;
    }
  }
  return true;
}

const buckets = new Map();

function checkRateLimit(bucket, maxHits, windowSec) {
  const key = crypto.createHash('sha256').update(String(bucket)).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const hits = (buckets.get(key) || []).filter((ts) => now - ts < windowSec);

  if (hits.length >= maxHits) {
    buckets.set(key, hits);
    return false;
  }
  hits.push(now);
  buckets.set(key, hits);
  return true;
}

module.exports = {
  isHttpsRequest,
  securityHeaders,
  isSameOriginRequest,
  checkRateLimit,
};
