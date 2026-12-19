const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const env = require('../config/env');
const {
  getSettings,
  getActiveTunnels,
  isRunPodWorker,
  normalizeRunPodBaseUrl,
} = require('./core');

function runPodAuthHeaders(worker) {
  const headers = { 'Content-Type': 'application/json' };
  const key = String(worker?.api_key || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = env.HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; STUDIO-KU/2.0)',
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    const text = await resp.text();
    return { ok: resp.ok, code: resp.status, body: text, error: null };
  } catch (err) {
    return { ok: false, code: 502, body: '', error: err.message || 'Gagal menghubungi server render' };
  } finally {
    clearTimeout(timer);
  }
}

async function pickLeastBusyTunnel() {
  const tunnels = await getActiveTunnels();
  if (!tunnels.length) {
    throw new Error('Belum ada server render aktif yang dikonfigurasi.');
  }
  const normalize = (t) => ({
    ...t,
    url: isRunPodWorker(t)
      ? normalizeRunPodBaseUrl(t.url)
      : String(t.url || '').trim().replace(/\/+$/, ''),
  });

  if (tunnels.length === 1) return normalize(tunnels[0]);

  const checks = await Promise.all(
    tunnels.map(async (t) => {
      const nt = normalize(t);
      const isRp = isRunPodWorker(nt);
      const res = await fetchWithTimeout(
        isRp ? `${nt.url}/health` : `${nt.url}/queue`,
        { headers: isRp ? runPodAuthHeaders(nt) : {} },
        5000
      );
      if (!res.ok) return { tunnel: nt, load: Number.MAX_SAFE_INTEGER };
      try {
        const j = JSON.parse(res.body);
        const load = isRp
          ? Number(j?.jobs?.inQueue || 0) + Number(j?.jobs?.inProgress || 0)
          : (j?.queue_running?.length || 0) + (j?.queue_pending?.length || 0);
        return { tunnel: nt, load };
      } catch {
        return { tunnel: nt, load: Number.MAX_SAFE_INTEGER };
      }
    })
  );

  checks.sort((a, b) => a.load - b.load);
  return checks[0].tunnel;
}

function buildPatchedWorkflow(params) {
  if (!fs.existsSync(env.WORKFLOW_PATH)) {
    throw new Error('File workflow REF2VA-UNC.json tidak ditemukan.');
  }
  const wf = JSON.parse(fs.readFileSync(env.WORKFLOW_PATH, 'utf8'));

  const mediaType = params.media_type === 'image' ? 'image' : 'video';
  const prompt = String(params.prompt || '').trim();
  const imageName = String(params.image || (mediaType === 'image' ? '' : '0.webp')).trim();
  const width = Math.max(256, Math.min(1920, parseInt(params.width ?? 480, 10) || 480));
  const height = Math.max(256, Math.min(1920, parseInt(params.height ?? 864, 10) || 864));
  const duration =
    mediaType === 'image'
      ? 0.2
      : Math.max(1.0, Math.min(30.0, parseFloat(params.duration ?? 5.0) || 5.0));
  const fps = Math.max(8, Math.min(60, parseInt(params.fps ?? 24, 10) || 24));
  const steps = Math.max(4, Math.min(30, parseInt(params.steps ?? 8, 10) || 8));
  const seed =
    params.seed !== undefined && Number(params.seed) > 0
      ? Math.floor(Number(params.seed))
      : crypto.randomInt(100000, 999999999999);

  const lora1 = params.lora1_strength !== undefined && params.lora1_strength !== '' ? parseFloat(params.lora1_strength) : 1.0;
  const lora2 = params.lora2_strength !== undefined && params.lora2_strength !== '' ? parseFloat(params.lora2_strength) : 0.7;
  const lora3 = params.lora3_strength !== undefined && params.lora3_strength !== '' ? parseFloat(params.lora3_strength) : 0.4;
  const refMaxSize = Math.max(256, Math.min(1024, parseInt(params.ref_max_size ?? 512, 10) || 512));

  if (wf['6']?.inputs) wf['6'].inputs.noise_seed = seed;
  if (wf['27']?.inputs) wf['27'].inputs.value = duration;
  if (wf['86']?.inputs) wf['86'].inputs.value = steps;
  if (wf['93']?.inputs) wf['93'].inputs.strength_model = lora1;
  if (wf['118']?.inputs) wf['118'].inputs.strength_model = lora2;
  if (wf['119']?.inputs) wf['119'].inputs.strength_model = lora3;
  if (wf['94_98']?.inputs) wf['94_98'].inputs.fps = fps;

  let refList = [];
  if (Array.isArray(params.images)) {
    refList = params.images.slice(0, 5).map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (!refList.length && mediaType !== 'image') {
    refList.push(imageName || '0.webp');
  }

  const refSlots = [
    ['102', '105'],
    ['121', '122'],
    ['123', '124'],
    ['125', '126'],
    ['127', '128'],
  ];

  if (wf['106']?.inputs) {
    wf['106'].inputs.prompt = prompt;
    wf['106'].inputs.width = width;
    wf['106'].inputs.height = height;

    refSlots.forEach(([loadId, scaleId], idx) => {
      const refKey = `ref_images.ref_image_${idx}`;
      if (idx < refList.length) {
        wf[loadId] = {
          inputs: { image: refList[idx] },
          class_type: 'LoadImage',
          _meta: { title: 'Load Image' },
        };
        wf[scaleId] = {
          inputs: { upscale_method: 'area', largest_size: refMaxSize, image: [loadId, 0] },
          class_type: 'ImageScaleToMaxDimension',
          _meta: { title: 'Scale Image to Max Dimension' },
        };
        wf['106'].inputs[refKey] = [scaleId, 0];
      } else {
        delete wf['106'].inputs[refKey];
        delete wf[loadId];
        delete wf[scaleId];
      }
    });
  }

  if (mediaType === 'image') {
    delete wf['94_46'];
    delete wf['94_98'];
    delete wf['83'];
    delete wf['94_101'];
    if (wf['94_100']?.inputs) {
      wf['94_100'].inputs.batch_index = 2;
      wf['94_100'].inputs.length = 1;
    }
    if (wf['94_102']?.inputs) {
      wf['94_102'].inputs.filename_prefix = 'STUDIOKU/Image';
      wf['94_102'].inputs.images = ['94_100', 0];
    }
  } else {
    const enableAudio = params.enable_audio === undefined || Number(params.enable_audio) === 1;
    if (!enableAudio) {
      if (wf['94_98']?.inputs) delete wf['94_98'].inputs.audio;
      delete wf['94_46'];
    }
  }

  return wf;
}

function estimateRenderSeconds(resolution, duration, steps = 8, queuePos = 0, refCount = 1) {
  const dur = Math.max(1, Math.min(30, Number(duration || 5)));
  const stMul = Math.max(4, Math.min(30, Number(steps || 8))) / 8.0;
  const secPerVidSec = resolution === '1080' ? 12.0 : resolution === '720' ? 7.5 : 4.5;
  const comfyWork = 18.0 + dur * secPerVidSec * stMul + Math.max(0, refCount - 1) * 3.0;
  const localWork = resolution === '1080' ? 25.0 : resolution === '720' ? 18.0 : 12.0;
  return Math.ceil(comfyWork + localWork + Math.max(0, queuePos) * 55.0);
}

async function autoFreeWorkerMemory(tunnelUrl) {
  const url = String(tunnelUrl || '').trim().replace(/\/+$/, '');
  if (!url) return false;
  const settings = await getSettings();
  if (Number(settings.auto_free_memory ?? 1) !== 1) return false;
  const res = await fetchWithTimeout(
    `${url}/free`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    },
    4000
  );
  return res.ok;
}

function extractMediaFromNode(nodeOut) {
  if (!nodeOut || typeof nodeOut !== 'object') return null;
  const keys = ['videos', 'video', 'gifs', 'images', 'files'];
  const candidates = [];

  for (const k of keys) {
    const v = nodeOut[k];
    if (!v) continue;
    if (Array.isArray(v)) {
      v.forEach((e) => e?.filename && candidates.push(e));
    } else if (v.filename) {
      candidates.push(v);
    }
  }
  if (!candidates.length) {
    for (const v of Object.values(nodeOut)) {
      if (Array.isArray(v)) v.forEach((e) => e?.filename && candidates.push(e));
      else if (v && typeof v === 'object' && v.filename) candidates.push(v);
    }
  }
  if (!candidates.length) return null;

  const videoCandidate = candidates.find((c) =>
    ['.mp4', '.webm', '.mov', '.mkv', '.gif'].includes(path.extname(String(c.filename)).toLowerCase())
  );
  return videoCandidate || candidates[0];
}

function extractRunPodVideoData(output) {
  if (!output) return null;
  const items = [];
  if (typeof output === 'string') {
    items.push(output);
  } else if (typeof output === 'object') {
    if (output.video || output.url || output.data) items.push(output);
    for (const k of ['videos', 'images', 'files', 'outputs', 'message']) {
      const v = output[k];
      if (!v) continue;
      if (Array.isArray(v)) items.push(...v);
      else if (typeof v === 'object') items.push(v);
    }
    if (!items.length) {
      for (const v of Object.values(output)) {
        if (typeof v === 'string' || (v && typeof v === 'object')) items.push(v);
      }
    }
  }

  for (const it of items) {
    if (typeof it === 'string' && it.trim()) {
      const s = it.trim();
      if (/^https?:\/\//i.test(s)) {
        const ext = path.extname(new URL(s).pathname).replace('.', '').toLowerCase() || 'mp4';
        return { mode: 'url', data: s, ext: ['mp4', 'webm', 'mov', 'gif'].includes(ext) ? ext : 'mp4' };
      }
      if (s.length > 1000) return { mode: 'base64', data: s, ext: 'mp4' };
    } else if (it && typeof it === 'object') {
      const url = String(it.url || it.video_url || '');
      if (/^https?:\/\//i.test(url)) {
        const ext = path.extname(new URL(url).pathname).replace('.', '').toLowerCase() || 'mp4';
        return { mode: 'url', data: url, ext: ['mp4', 'webm', 'mov', 'gif'].includes(ext) ? ext : 'mp4' };
      }
      const b64 = String(it.data || it.video || it.base64 || '');
      if (b64) {
        if (/^https?:\/\//i.test(b64)) return { mode: 'url', data: b64, ext: 'mp4' };
        const ext = path.extname(String(it.filename || it.name || '')).replace('.', '').toLowerCase();
        return { mode: 'base64', data: b64, ext: ['mp4', 'webm', 'mov', 'gif'].includes(ext) ? ext : 'mp4' };
      }
    }
  }
  return null;
}

module.exports = {
  runPodAuthHeaders,
  fetchWithTimeout,
  pickLeastBusyTunnel,
  buildPatchedWorkflow,
  estimateRenderSeconds,
  autoFreeWorkerMemory,
  extractMediaFromNode,
  extractRunPodVideoData,
};
