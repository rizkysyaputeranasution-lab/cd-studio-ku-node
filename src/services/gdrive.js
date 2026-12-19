const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { getSettings } = require('./core');

let tokenCache = { hash: '', accessToken: '', exp: 0 };

async function getGoogleDriveConfig(settings = null) {
  const st = settings || (await getSettings());
  const cid = String(st.gdrive_client_id || st.google_client_id || '').trim();
  const csec = String(st.gdrive_client_secret || st.google_client_secret || '').trim();
  const rtok = String(st.gdrive_refresh_token || '').trim();
  const fid = String(st.gdrive_folder_id || '').trim();

  return {
    enabled: Number(st.gdrive_enabled || 0) === 1,
    delete_local: Number(st.gdrive_delete_local || 0) === 1,
    client_id: cid,
    client_secret: csec,
    refresh_token: rtok,
    folder_id: fid,
    account_email: String(st.gdrive_account_email || '').trim(),
    ready: Boolean(cid && csec && rtok),
  };
}

function clearGoogleDriveTokenCache() {
  tokenCache = { hash: '', accessToken: '', exp: 0 };
}

async function getGoogleDriveAccessToken(settings = null, forceRefresh = false) {
  const cfg = await getGoogleDriveConfig(settings);
  if (!cfg.ready) return null;

  const keyHash = crypto.createHash('sha256').update(`${cfg.client_id}|${cfg.refresh_token}`).digest('hex');
  if (!forceRefresh && tokenCache.hash === keyHash && tokenCache.accessToken && tokenCache.exp > Date.now() + 60000) {
    return tokenCache.accessToken;
  }

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.client_id,
      client_secret: cfg.client_secret,
      refresh_token: cfg.refresh_token,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!resp.ok) return null;

  const j = await resp.json().catch(() => null);
  if (!j?.access_token) return null;

  tokenCache = {
    hash: keyHash,
    accessToken: j.access_token,
    exp: Date.now() + Math.max(300, Number(j.expires_in || 3500)) * 1000,
  };
  return j.access_token;
}

async function uploadBufferToGoogleDrive(buffer, fileName, mimeType = 'application/octet-stream') {
  if (!buffer || buffer.length < 64) return null;
  const st = await getSettings();
  const cfg = await getGoogleDriveConfig(st);
  if (!cfg.ready) return null;
  const token = await getGoogleDriveAccessToken(st);
  if (!token) return null;

  const meta = { name: fileName, mimeType };
  if (cfg.folder_id) meta.parents = [cfg.folder_id];

  const initResp = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(buffer.length),
    },
    body: JSON.stringify(meta),
  });
  const uploadLocation = initResp.headers.get('location');
  if (!initResp.ok || !uploadLocation) return null;

  const putResp = await fetch(uploadLocation, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': mimeType,
      'Content-Length': String(buffer.length),
    },
    body: buffer,
  });
  if (!putResp.ok) return null;
  const j = await putResp.json().catch(() => null);
  return j?.id ? String(j.id) : null;
}

async function uploadFileToGoogleDrive(localPath, fileName, mimeType = 'video/mp4') {
  if (!fs.existsSync(localPath)) return null;
  const buf = fs.readFileSync(localPath);
  if (buf.length < 100) return null;
  return uploadBufferToGoogleDrive(buf, fileName, mimeType);
}

async function streamRemoteVideoDirectlyToGoogleDrive(remoteUrl, fileName, mimeType = 'video/mp4') {
  const st = await getSettings();
  const cfg = await getGoogleDriveConfig(st);
  if (!cfg.enabled || !cfg.ready) return null;
  const resp = await fetch(remoteUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; STUDIO-KU/2.0)' } });
  if (!resp.ok) return null;
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 200) return null;
  return uploadBufferToGoogleDrive(buf, fileName, mimeType);
}

async function downloadGoogleDriveFileToTemp(fileId, ext = 'jpg') {
  const token = await getGoogleDriveAccessToken();
  if (!token || !fileId) return null;
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) return null;
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 64) return null;
  const safeExt = String(ext || 'jpg').replace(/[^a-zA-Z0-9]/g, '') || 'jpg';
  const tmpPath = path.join(os.tmpdir(), `sk_gd_${crypto.randomBytes(8).toString('hex')}.${safeExt}`);
  fs.writeFileSync(tmpPath, buf);
  return tmpPath;
}

async function deleteGoogleDriveFile(fileId) {
  const fid = String(fileId || '').trim();
  if (!fid) return;
  const token = await getGoogleDriveAccessToken();
  if (!token) return;
  await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fid)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
}

async function streamGoogleDriveFile(req, res, fileId, downloadName = 'studioku-video.mp4', download = false) {
  const token = await getGoogleDriveAccessToken();
  if (!token) return res.status(503).send('Google Drive storage is not connected');

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const headers = { Authorization: `Bearer ${token}` };
  const isImage = /\.(png|jpe?g|webp|gif)$/i.test(downloadName);

  if (!download && !isImage && req.headers.range) {
    const m = String(req.headers.range).match(/^bytes=(\d+)-$/i);
    if (m) {
      const start = parseInt(m[1], 10);
      const chunkLen = start === 0 ? 524287 : 1572863;
      headers.Range = `bytes=${start}-${start + chunkLen}`;
    } else {
      headers.Range = req.headers.range;
    }
  }

  const upstream = await fetch(url, { headers });
  res.status(upstream.status);
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', isImage ? 'public, max-age=86400' : 'private, max-age=3600');
  if (download) {
    const safeName = downloadName.replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }
  for (const h of ['content-type', 'content-length', 'content-range']) {
    const val = upstream.headers.get(h);
    if (val) res.setHeader(h, val);
  }

  if (upstream.body) {
    Readable.fromWeb(upstream.body).pipe(res);
  } else {
    res.end();
  }
}

module.exports = {
  getGoogleDriveConfig,
  clearGoogleDriveTokenCache,
  getGoogleDriveAccessToken,
  uploadBufferToGoogleDrive,
  uploadFileToGoogleDrive,
  streamRemoteVideoDirectlyToGoogleDrive,
  downloadGoogleDriveFileToTemp,
  deleteGoogleDriveFile,
  streamGoogleDriveFile,
};
