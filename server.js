const path = require('path');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');

const env = require('./src/config/env');
const { initDatabase } = require('./src/config/db');
const { securityHeaders, isHttpsRequest } = require('./src/middleware/security');
const { ensureLocalStorageDirs } = require('./src/services/media');

const webhookRoutes = require('./src/routes/webhook');
const authRoutes = require('./src/routes/auth');
const apiRoutes = require('./src/routes/api');
const pageRoutes = require('./src/routes/pages');

const app = express();

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(securityHeaders);
app.use(cookieParser());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

app.use(
  session({
    name: 'studioku_sid',
    secret: env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: 'auto',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

app.use((req, res, next) => {
  if (req.session && isHttpsRequest(req)) {
    req.session.cookie.sameSite = 'none';
    req.session.cookie.secure = true;
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.use(webhookRoutes);
app.use(authRoutes);
app.use(apiRoutes);
app.use(pageRoutes);

app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ ok: false, error: 'Endpoint tidak ditemukan.' });
  }
  return res.status(404).send('404 — Halaman tidak ditemukan');
});

app.use((err, req, res, next) => {
  console.error('[Server Error]', err);
  if (res.headersSent) return next(err);
  return res.status(500).json({ ok: false, error: 'Terjadi kesalahan internal server.' });
});

async function start() {
  ensureLocalStorageDirs();
  await initDatabase();
  app.listen(env.PORT, '0.0.0.0', () => {
    console.log(`[${env.APP_NAME}] Node.js server berjalan di http://127.0.0.1:${env.PORT}`);
  });
}

start().catch((err) => {
  console.error('Gagal menjalankan server:', err);
  process.exit(1);
});
