const fs = require('fs');
const path = require('path');
const env = require('../config/env');

const MIME_MAP = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

function ensureLocalStorageDirs() {
  for (const dir of [
    env.STORAGE_DIR,
    env.REF_UPLOAD_DIR,
    env.AVATAR_UPLOAD_DIR,
    env.OUTPUT_VIDEO_DIR,
    env.OUTPUT_THUMB_DIR,
  ]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function detectMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).replace('.', '').toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

async function downloadRemoteToLocal(remoteUrl, destPath) {
  ensureLocalStorageDirs();
  const resp = await fetch(remoteUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; STUDIO-KU/2.0)' } });
  if (!resp.ok) return false;
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 1024) return false;
  fs.writeFileSync(destPath, buf);
  return true;
}

function unlinkLocalThumb(thumbFile) {
  const fname = path.basename(String(thumbFile || '').trim());
  if (!fname) return;
  const full = path.join(env.OUTPUT_THUMB_DIR, fname);
  if (fs.existsSync(full)) fs.unlinkSync(full);
}

function unlinkLocalMediaFromUrl(url) {
  if (!url || !String(url).includes('action=local_view')) return;
  try {
    const parsed = new URL(url, 'http://localhost');
    const fname = path.basename(parsed.searchParams.get('f') || '');
    if (!fname) return;
    const full = path.join(env.OUTPUT_VIDEO_DIR, fname);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch {}
}

function serveLocalMediaFile(req, res, filePath, download = false) {
  if (!fs.existsSync(filePath)) return res.status(404).send('File tidak ditemukan');

  const stat = fs.statSync(filePath);
  const size = stat.size;
  const mime = detectMimeType(filePath);
  const safeName = path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, '_');

  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safeName}"`);

  let start = 0;
  let end = size - 1;
  const range = req.headers.range;

  if (range) {
    const m = String(range).match(/bytes=(\d*)-(\d*)/i);
    if (m) {
      if (m[1]) start = parseInt(m[1], 10);
      if (m[2]) end = parseInt(m[2], 10);
      if (start > end || start >= size) {
        res.status(416).setHeader('Content-Range', `bytes */${size}`);
        return res.end();
      }
      end = Math.min(end, size - 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
  }

  res.setHeader('Content-Length', end - start + 1);
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

module.exports = {
  ensureLocalStorageDirs,
  detectMimeType,
  downloadRemoteToLocal,
  unlinkLocalThumb,
  unlinkLocalMediaFromUrl,
  serveLocalMediaFile,
};
