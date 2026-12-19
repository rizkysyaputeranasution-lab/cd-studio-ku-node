const path = require('path');
require('dotenv').config();

const ROOT_DIR = path.resolve(__dirname, '../..');
const STORAGE_DIR = path.join(ROOT_DIR, 'storage');

const toBool = (val, fallback = false) => {
  if (val === undefined || val === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(val).toLowerCase());
};

module.exports = {
  PORT: parseInt(process.env.PORT || '3000', 10),
  NODE_ENV: process.env.NODE_ENV || 'production',
  APP_NAME: process.env.APP_NAME || 'STUDIO-KU',
  APP_URL: (process.env.APP_URL || '').replace(/\/+$/, ''),
  SESSION_SECRET: process.env.SESSION_SECRET || 'studioku-secret-change-me',

  DB_HOST: process.env.DB_HOST || '127.0.0.1',
  DB_PORT: parseInt(process.env.DB_PORT || '3306', 10),
  DB_NAME: process.env.DB_NAME || 'studioku_db',
  DB_USER: process.env.DB_USER || 'root',
  DB_PASS: process.env.DB_PASS || '',

  DEFAULT_TUNNEL_URL: process.env.DEFAULT_TUNNEL_URL || 'https://wolfgg.online',
  REQUIRE_HTTPS_TUNNEL: toBool(process.env.REQUIRE_HTTPS_TUNNEL, false),

  ROOT_DIR,
  WORKFLOW_PATH: path.join(ROOT_DIR, 'workflows', 'REF2VA-UNC.json'),
  STORAGE_DIR,
  REF_UPLOAD_DIR: path.join(STORAGE_DIR, 'uploads', 'refs'),
  AVATAR_UPLOAD_DIR: path.join(STORAGE_DIR, 'uploads', 'avatars'),
  OUTPUT_VIDEO_DIR: path.join(STORAGE_DIR, 'outputs', 'videos'),
  OUTPUT_THUMB_DIR: path.join(STORAGE_DIR, 'outputs', 'thumbs'),

  MIDTRANS_ENABLED: toBool(process.env.MIDTRANS_ENABLED, false),
  MIDTRANS_MODE: process.env.MIDTRANS_MODE || 'sandbox',
  MIDTRANS_SERVER_KEY: process.env.MIDTRANS_SERVER_KEY || '',
  MIDTRANS_CLIENT_KEY: process.env.MIDTRANS_CLIENT_KEY || '',

  SHOPEEPAY_ENABLED: toBool(process.env.SHOPEEPAY_ENABLED, false),
  SHOPEEPAY_BASE_URL: process.env.SHOPEEPAY_BASE_URL || '',
  SHOPEEPAY_API_KEY: process.env.SHOPEEPAY_API_KEY || '',
  SHOPEEPAY_TOKEN: process.env.SHOPEEPAY_TOKEN || '',

  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || '',
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || '',
  GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI || '',

  DEFAULT_ADMIN_EMAIL: process.env.DEFAULT_ADMIN_EMAIL || 'admin@studioku.com',
  DEFAULT_ADMIN_PASSWORD: process.env.DEFAULT_ADMIN_PASSWORD || 'admin123',

  HTTP_TIMEOUT_MS: parseInt(process.env.HTTP_TIMEOUT_MS || '120000', 10),
  HTTP_STREAM_TIMEOUT_MS: parseInt(process.env.HTTP_STREAM_TIMEOUT_MS || '300000', 10),
  MAX_UPLOAD_BYTES: parseInt(process.env.MAX_UPLOAD_BYTES || String(20 * 1024 * 1024), 10),
};
