const express = require('express');
const multer = require('multer');
const env = require('../config/env');
const { currentUser } = require('../services/core');
const { isSameOriginRequest } = require('../middleware/security');

const userHandlers = require('./api/user');
const billingHandlers = require('./api/billing');
const studioHandlers = require('./api/studio');
const adminHandlers = require('./api/admin');

const router = express.Router();

const uploadMem = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.MAX_UPLOAD_BYTES },
});

const handlers = {
  ...userHandlers,
  ...billingHandlers,
  ...studioHandlers,
  ...adminHandlers,
};

async function requireAuthUser(req, res) {
  const user = await currentUser(req);
  if (!user) {
    res.status(401).json({
      ok: false,
      auth_required: true,
      error: 'Sesi login berakhir. Silakan masuk kembali.',
    });
    return null;
  }
  return user;
}

async function requireAdminUser(req, res) {
  const user = await requireAuthUser(req, res);
  if (!user) return null;
  if (user.role !== 'admin') {
    res.status(403).json({ ok: false, error: 'Akses khusus Administrator.' });
    return null;
  }
  return user;
}

async function apiDispatcher(req, res) {
  if (['POST', 'PUT', 'DELETE'].includes(req.method.toUpperCase())) {
    if (!isSameOriginRequest(req)) {
      return res.status(403).json({
        ok: false,
        error: 'Permintaan lintas origin ditolak demi keamanan.',
      });
    }
  }

  const action = String(req.query.action || req.body?.action || '').trim();
  const handler = handlers[action];
  if (!handler) {
    return res.status(404).json({ ok: false, error: 'Endpoint action tidak dikenal.' });
  }

  const ctx = {
    input: { ...(req.body || {}) },
    requireAuthUser: () => requireAuthUser(req, res),
    requireAdminUser: () => requireAdminUser(req, res),
  };

  try {
    await handler(req, res, ctx);
  } catch (err) {
    console.error(`[API Error: ${action}]`, err);
    if (res.headersSent) return;
    const cu = await currentUser(req).catch(() => null);
    const msg =
      cu?.role === 'admin'
        ? `Terjadi kesalahan server: ${err.message}`
        : 'Terjadi kesalahan internal server. Silakan coba lagi.';
    res.status(500).json({ ok: false, error: msg });
  }
}

function conditionalUpload(req, res, next) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('multipart/form-data')) return next();
  return uploadMem.any()(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        ok: false,
        error: err.code === 'LIMIT_FILE_SIZE' ? 'Ukuran file melebihi batas maksimal.' : err.message,
      });
    }
    next();
  });
}

router.all('/api', conditionalUpload, apiDispatcher);
router.all('/api.php', conditionalUpload, apiDispatcher);

module.exports = router;
