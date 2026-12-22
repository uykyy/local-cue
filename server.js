const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 8443;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_DIR = path.join(__dirname, 'certs');
const KEY_PATH = process.env.TLS_KEY || path.join(CERT_DIR, 'key.pem');
const CERT_PATH = process.env.TLS_CERT || path.join(CERT_DIR, 'cert.pem');
const CAMERAS_FILE = process.env.CAMERAS_FILE || path.join(__dirname, 'cameras.json');
const MAX_BODY_BYTES = 16 * 1024;
const RTC_MAX_BODY_BYTES = 128 * 1024;
const HEARTBEAT_MS = 15000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

const ROUTE_FILES = {
  '/': 'index.html',
  '/director': 'director.html',
  '/cam': 'cam.html',
  '/multiview': 'multiview.html',
  '/obs': 'obs.html',
};

const RTC_SIGNAL_TYPES = new Set([
  'offer',
  'answer',
  'candidate',
  'request-offer',
  'stop',
]);

const DEFAULT_CAMERAS = [
  { id: 1, name: 'CAM 1', note: 'Wide / Utama' },
  { id: 2, name: 'CAM 2', note: 'Medium' },
  { id: 3, name: 'CAM 3', note: 'Close-Up' },
  { id: 4, name: 'CAM 4', note: 'Angle Bebas' },
];

function cloneDefaultCameras() {
  return DEFAULT_CAMERAS.map((cam) => ({ ...cam }));
}

function loadCameras() {
  const defaults = cloneDefaultCameras();
  if (!fs.existsSync(CAMERAS_FILE)) {
    return defaults;
  }
  try {
    const raw = fs.readFileSync(CAMERAS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.cameras) ? parsed.cameras : null);
    if (!list) {
      console.warn('[WARN] Format cameras.json tidak valid, memakai default.');
      return defaults;
    }
    const byId = new Map();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = Number(item.id);
      if (!Number.isInteger(id)) continue;
      byId.set(id, item);
    }
    return defaults.map((def) => {
      const saved = byId.get(def.id);
      if (!saved) return def;
      const name = typeof saved.name === 'string' && saved.name.trim()
        ? saved.name.trim().slice(0, 24)
        : def.name;
      const note = typeof saved.note === 'string'
        ? saved.note.trim().slice(0, 40)
        : def.note;
      const rotation = normalizeRotation(saved.rotation);
      return { id: def.id, name, note, rotation };
    });
  } catch (err) {
    console.warn('[WARN] Gagal membaca ' + path.basename(CAMERAS_FILE) + ': ' + err.message);
    return defaults;
  }
}

function saveCameras() {
  const data = state.cameras.map((cam) => ({
    id: cam.id,
    name: cam.name,
    note: cam.note,
    rotation: normalizeRotation(cam.rotation),
  }));
  const payload = JSON.stringify({ updatedAt: Date.now(), cameras: data }, null, 2) + '\n';
  const tmpFile = CAMERAS_FILE + '.tmp';
  try {
    fs.mkdirSync(path.dirname(CAMERAS_FILE), { recursive: true });
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, CAMERAS_FILE);
    return true;
  } catch (err) {
    console.error('[WARN] Gagal menyimpan ' + path.basename(CAMERAS_FILE) + ': ' + err.message);
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // Abaikan
    }
    return false;
  }
}

const VALID_ROTATIONS = new Set([0, 90, 180, 270]);

function normalizeRotation(val) {
  if (val === 'auto' || val === null || val === undefined || val === '') return 'auto';
  const n = Number(val);
  return VALID_ROTATIONS.has(n) ? n : 'auto';
}

function parseRotationInput(val) {
  if (val === 'auto') return 'auto';
  if (val === 0 || val === 90 || val === 180 || val === 270) return val;
  if (typeof val === 'string' && /^(0|90|180|270)$/.test(val.trim())) return Number(val.trim());
  return null;
}

function normalizePgmIds(input) {
  if (!Array.isArray(input)) return [];
  const validIds = new Set(state.cameras.map((c) => c.id));
  const seen = new Set();
  for (const raw of input) {
    const id = Number(raw);
    if (Number.isInteger(id) && validIds.has(id)) seen.add(id);
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function setPgmIds(input) {
  state.pgmIds = normalizePgmIds(input);
  state.pgmId = state.pgmIds.length ? state.pgmIds[0] : null;
}

const state = {
  version: 1,
  updatedAt: Date.now(),
  cameras: loadCameras().map((cam) => ({ ...cam, rotation: normalizeRotation(cam.rotation) })),
  pgmId: null,
  pgmIds: [],
  prvId: 1,
  cue: {
    id: 0,
    text: '',
    target: 'all',
    level: 'info',
    sentAt: 0,
    expiresAt: 0,
  },
  ping: {
    id: 0,
    target: 'all',
    sentAt: 0,
  },
};

const clients = new Set();
const rtcPeers = new Map();
let cueTimer = null;
let httpsEnabled = false;

function getLocalIPs() {
  try {
    const interfaces = os.networkInterfaces();
    const ips = [];
    for (const name of Object.keys(interfaces)) {
      for (const net of interfaces[name] || []) {
        const isIPv4 = net.family === 'IPv4' || net.family === 4;
        if (isIPv4 && !net.internal) {
          ips.push({ name, address: net.address });
        }
      }
    }
    return ips;
  } catch {
    return [];
  }
}

function generatePeerId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 16);
  }
  return crypto.randomBytes(8).toString('hex');
}

function sanitizePeerId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

function sendSseJson(res, payload) {
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function prepareSseResponse(req, res) {
  setCorsHeaders(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  req.setTimeout(0);
  res.setTimeout(0);
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }
  res.write(': connected\n\n');
}

function getOnlineStats() {
  const onlineCams = {};
  const videoCams = {};
  const obsViewers = {};
  let directors = 0;
  let multiviews = 0;

  for (const cam of state.cameras) {
    const key = String(cam.id);
    onlineCams[key] = 0;
    videoCams[key] = 0;
    obsViewers[key] = 0;
  }

  for (const client of clients) {
    if (client.role === 'cam' && client.camId && onlineCams[String(client.camId)] !== undefined) {
      onlineCams[String(client.camId)] += 1;
    } else if (client.role === 'director') {
      directors += 1;
    } else if (client.role === 'multiview') {
      multiviews += 1;
    }
  }

  for (const peer of rtcPeers.values()) {
    const key = String(peer.camId);
    if (peer.role === 'sender' && videoCams[key] !== undefined) {
      videoCams[key] += 1;
    } else if (peer.role === 'receiver' && obsViewers[key] !== undefined) {
      obsViewers[key] += 1;
    }
  }

  return {
    onlineCams,
    videoCams,
    obsViewers,
    directors,
    multiviews,
    totalClients: clients.size,
  };
}

function getRtcStatus() {
  const channels = {};
  for (const cam of state.cameras) {
    channels[String(cam.id)] = {
      name: cam.name,
      senders: [],
      receivers: [],
    };
  }
  for (const peer of rtcPeers.values()) {
    const bucket = channels[String(peer.camId)];
    if (!bucket) continue;
    const info = {
      peerId: peer.peerId,
      isHttps: peer.isHttps,
      connectedAt: peer.connectedAt,
    };
    if (peer.role === 'sender') {
      bucket.senders.push(info);
    } else {
      bucket.receivers.push(info);
    }
  }
  return {
    httpsEnabled,
    httpPort: PORT,
    httpsPort: httpsEnabled ? HTTPS_PORT : null,
    totalPeers: rtcPeers.size,
    channels,
  };
}

function getSnapshot() {
  const stats = getOnlineStats();
  return {
    version: state.version,
    updatedAt: state.updatedAt,
    serverTime: Date.now(),
    httpPort: PORT,
    httpsEnabled,
    httpsPort: httpsEnabled ? HTTPS_PORT : null,
    cameras: state.cameras,
    pgmId: state.pgmId,
    pgmIds: state.pgmIds.slice(),
    prvId: state.prvId,
    cue: state.cue,
    ping: state.ping,
    onlineCams: stats.onlineCams,
    videoCams: stats.videoCams,
    obsViewers: stats.obsViewers,
    directors: stats.directors,
    multiviews: stats.multiviews,
    totalClients: stats.totalClients,
  };
}

function broadcastState() {
  const payload = `data: ${JSON.stringify(getSnapshot())}\n\n`;
  for (const client of clients) {
    try {
      client.res.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

function commitState() {
  state.version += 1;
  state.updatedAt = Date.now();
  broadcastState();
}

function findCamera(id) {
  const num = Number(id);
  if (!Number.isInteger(num)) return null;
  return state.cameras.find((cam) => cam.id === num) || null;
}

function notifyRtcChannel(camId, excludePeerId, message) {
  const dead = [];
  for (const [id, peer] of rtcPeers.entries()) {
    if (peer.camId !== camId || id === excludePeerId) continue;
    if (!sendSseJson(peer.res, message)) {
      dead.push({ id, peer });
    }
  }
  for (const item of dead) {
    removeRtcPeer(item.id, item.peer, false);
  }
}

function removeRtcPeer(peerId, peerRef, shouldBroadcast = true) {
  if (rtcPeers.get(peerId) !== peerRef) return false;
  rtcPeers.delete(peerId);
  notifyRtcChannel(peerRef.camId, peerId, {
    type: 'peer-left',
    role: peerRef.role,
    peerId,
    camId: peerRef.camId,
  });
  if (shouldBroadcast) {
    broadcastState();
  }
  return true;
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, statusCode, data) {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject({ status: 413, message: 'Payload terlalu besar' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject({ status: 400, message: 'Format JSON tidak valid' });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject({ status: 400, message: 'Gagal membaca request' });
    });
  });
}

function clearCue() {
  if (cueTimer) {
    clearTimeout(cueTimer);
    cueTimer = null;
  }
  state.cue = {
    id: state.cue.id + 1,
    text: '',
    target: 'all',
    level: 'info',
    sentAt: Date.now(),
    expiresAt: 0,
  };
  commitState();
}

function renderFallbackPage(title, desc) {
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0b1110;
      color: #e6ecea;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 20px;
    }
    .card {
      max-width: 440px;
      background: #131d1b;
      border: 1px solid #223531;
      border-radius: 16px;
      padding: 24px;
    }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9fb0ab; line-height: 1.5; margin: 0; }
    code { color: #6ee7b7; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${desc}</p>
  </div>
</body>
</html>`;
}

function handleRtcEvents(req, res, searchParams, isHttps) {
  const roleRaw = searchParams.get('role') || '';
  if (roleRaw !== 'sender' && roleRaw !== 'receiver') {
    sendJson(res, 400, { error: 'Parameter role harus sender atau receiver' });
    return;
  }
  const camObj = findCamera(searchParams.get('camId'));
  if (!camObj) {
    sendJson(res, 400, { error: 'Parameter camId tidak valid' });
    return;
  }

  const peerId = sanitizePeerId(searchParams.get('peerId')) || generatePeerId();

  prepareSseResponse(req, res);

  // Jika peerId yang sama tersambung ulang, tutup stream lama
  const prevSameId = rtcPeers.get(peerId);
  if (prevSameId) {
    rtcPeers.delete(peerId);
    try {
      prevSameId.res.end();
    } catch {
      // Abaikan
    }
  }

  // Batasi 1 sender video aktif per channel kamera
  if (roleRaw === 'sender') {
    for (const [oldId, oldPeer] of rtcPeers.entries()) {
      if (oldPeer.role === 'sender' && oldPeer.camId === camObj.id && oldId !== peerId) {
        sendSseJson(oldPeer.res, { type: 'replaced', camId: camObj.id });
        rtcPeers.delete(oldId);
        try {
          oldPeer.res.end();
        } catch {
          // Abaikan
        }
      }
    }
  }

  const existingSenders = [];
  const existingReceivers = [];
  for (const peer of rtcPeers.values()) {
    if (peer.camId !== camObj.id) continue;
    if (peer.role === 'sender') {
      existingSenders.push(peer.peerId);
    } else {
      existingReceivers.push(peer.peerId);
    }
  }

  const peer = {
    peerId,
    role: roleRaw,
    camId: camObj.id,
    res,
    isHttps,
    connectedAt: Date.now(),
  };
  rtcPeers.set(peerId, peer);

  sendSseJson(res, {
    type: 'init',
    peerId,
    role: roleRaw,
    camId: camObj.id,
    senders: existingSenders,
    receivers: existingReceivers,
  });

  notifyRtcChannel(camObj.id, peerId, {
    type: 'peer-joined',
    role: roleRaw,
    peerId,
    camId: camObj.id,
  });
  broadcastState();

  const cleanup = () => {
    removeRtcPeer(peerId, peer, true);
  };

  res.on('close', cleanup);
  res.on('error', cleanup);
}

async function handleRtcSignal(req, res) {
  let body;
  try {
    body = await readJsonBody(req, RTC_MAX_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.message || 'Bad request' });
    return;
  }

  const cam = findCamera(body.camId);
  if (!cam) {
    sendJson(res, 400, { error: 'Kamera tidak ditemukan' });
    return;
  }

  const from = sanitizePeerId(body.from);
  if (!from) {
    sendJson(res, 400, { error: 'Parameter from tidak valid' });
    return;
  }

  const signalType = typeof body.signalType === 'string' ? body.signalType.trim() : '';
  if (!RTC_SIGNAL_TYPES.has(signalType)) {
    sendJson(res, 400, { error: 'Tipe sinyal WebRTC tidak didukung' });
    return;
  }

  if (signalType !== 'stop') {
    const fromPeer = rtcPeers.get(from);
    if (!fromPeer || fromPeer.camId !== cam.id) {
      sendJson(res, 200, { ok: true, delivered: 0, ignored: 'sender-offline' });
      return;
    }
  }

  const toRaw = typeof body.to === 'string' ? body.to.trim() : '';
  const targets = [];

  if (toRaw === 'sender') {
    for (const peer of rtcPeers.values()) {
      if (peer.camId === cam.id && peer.role === 'sender' && peer.peerId !== from) {
        targets.push(peer);
      }
    }
  } else if (toRaw === 'receivers' || toRaw === '') {
    for (const peer of rtcPeers.values()) {
      if (peer.camId === cam.id && peer.role === 'receiver' && peer.peerId !== from) {
        targets.push(peer);
      }
    }
  } else {
    const targetId = sanitizePeerId(toRaw);
    const target = rtcPeers.get(targetId);
    if (target && target.camId === cam.id && target.peerId !== from) {
      targets.push(target);
    }
  }

  const envelope = {
    type: 'signal',
    camId: cam.id,
    from,
    signalType,
    data: body.data !== undefined ? body.data : null,
    ts: Date.now(),
  };

  let delivered = 0;
  const dead = [];
  for (const target of targets) {
    if (sendSseJson(target.res, envelope)) {
      delivered += 1;
    } else {
      dead.push(target);
    }
  }

  if (dead.length > 0) {
    for (const item of dead) {
      removeRtcPeer(item.peerId, item, false);
    }
    broadcastState();
  }

  sendJson(res, 200, { ok: true, delivered });
}

async function handleApi(req, res, cleanPath, searchParams, isHttps) {
  if (req.method === 'OPTIONS') {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && cleanPath === '/api/health') {
    const stats = getOnlineStats();
    sendJson(res, 200, {
      status: 'ok',
      stage: 3,
      protocol: isHttps ? 'https' : 'http',
      httpPort: PORT,
      httpsEnabled,
      httpsPort: httpsEnabled ? HTTPS_PORT : null,
      node: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      ...stats,
      ips: getLocalIPs(),
    });
    return;
  }

  if (req.method === 'GET' && cleanPath === '/api/state') {
    sendJson(res, 200, getSnapshot());
    return;
  }

  if (req.method === 'GET' && cleanPath === '/api/rtc/status') {
    sendJson(res, 200, getRtcStatus());
    return;
  }

  if (req.method === 'GET' && cleanPath === '/api/rtc/events') {
    handleRtcEvents(req, res, searchParams, isHttps);
    return;
  }

  if (req.method === 'GET' && cleanPath === '/api/events') {
    const roleRaw = searchParams.get('role') || 'viewer';
    const role = ['director', 'cam', 'multiview'].includes(roleRaw) ? roleRaw : 'viewer';
    const camObj = role === 'cam' ? findCamera(searchParams.get('camId')) : null;

    prepareSseResponse(req, res);

    const client = {
      res,
      role,
      camId: camObj ? camObj.id : null,
    };
    clients.add(client);
    broadcastState();

    const cleanup = () => {
      if (clients.delete(client)) {
        broadcastState();
      }
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Metode tidak didukung' });
    return;
  }

  if (cleanPath === '/api/rtc/signal') {
    await handleRtcSignal(req, res);
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.message || 'Bad request' });
    return;
  }

  if (cleanPath === '/api/pgm') {
    if (body.all === true) {
      setPgmIds(state.cameras.map((c) => c.id));
      state.prvId = null;
      commitState();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    if (body.all === false) {
      setPgmIds([]);
      commitState();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    if (Array.isArray(body.ids)) {
      setPgmIds(body.ids);
      if (state.prvId !== null && state.pgmIds.includes(state.prvId)) {
        state.prvId = null;
      }
      commitState();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    if (body.id === null || body.id === '' || body.id === 0) {
      setPgmIds([]);
      commitState();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    const cam = findCamera(body.id);
    if (!cam) {
      sendJson(res, 400, { error: 'Kamera tidak ditemukan' });
      return;
    }

    if (body.mode === 'toggle' || typeof body.active === 'boolean') {
      const isActive = state.pgmIds.includes(cam.id);
      const nextActive = typeof body.active === 'boolean' ? body.active : !isActive;
      if (nextActive) {
        setPgmIds(state.pgmIds.concat(cam.id));
        if (state.prvId === cam.id) state.prvId = null;
      } else {
        setPgmIds(state.pgmIds.filter((id) => id !== cam.id));
      }
      commitState();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    if (body.swap && state.pgmId !== null && state.pgmId !== cam.id) {
      state.prvId = state.pgmId;
    } else if (state.prvId === cam.id) {
      state.prvId = null;
    }

    setPgmIds([cam.id]);
    commitState();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/prv') {
    if (body.id === null || body.id === '' || body.id === 0) {
      state.prvId = null;
      commitState();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    const cam = findCamera(body.id);
    if (!cam) {
      sendJson(res, 400, { error: 'Kamera tidak ditemukan' });
      return;
    }

    if (state.pgmIds.includes(cam.id)) {
      sendJson(res, 200, { ok: true, ignored: true, state: getSnapshot() });
      return;
    }

    state.prvId = cam.id;
    commitState();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/cut') {
    if (state.prvId !== null) {
      const oldPgm = state.pgmId;
      setPgmIds([state.prvId]);
      state.prvId = oldPgm;
      commitState();
    }
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/blackout') {
    setPgmIds([]);
    if (body.clearPrv) {
      state.prvId = null;
    }
    commitState();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/cue') {
    const rawText = typeof body.text === 'string' ? body.text.trim() : '';
    const text = rawText.slice(0, 160);
    if (!text) {
      clearCue();
      sendJson(res, 200, { ok: true, state: getSnapshot() });
      return;
    }

    let target = 'all';
    if (body.target !== undefined && body.target !== null && body.target !== 'all') {
      const cam = findCamera(body.target);
      if (!cam) {
        sendJson(res, 400, { error: 'Target kamera tidak ditemukan' });
        return;
      }
      target = String(cam.id);
    }

    const level = ['info', 'warn', 'urgent'].includes(body.level) ? body.level : 'info';
    const durationSec = Math.max(0, Math.min(300, Number(body.durationSec) || 0));
    const now = Date.now();

    if (cueTimer) {
      clearTimeout(cueTimer);
      cueTimer = null;
    }

    state.cue = {
      id: state.cue.id + 1,
      text,
      target,
      level,
      sentAt: now,
      expiresAt: durationSec > 0 ? now + durationSec * 1000 : 0,
    };

    if (durationSec > 0) {
      cueTimer = setTimeout(() => {
        clearCue();
      }, durationSec * 1000);
    }

    commitState();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/cue/clear') {
    clearCue();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/ping') {
    let target = 'all';
    if (body.target !== undefined && body.target !== null && body.target !== 'all') {
      const cam = findCamera(body.target);
      if (!cam) {
        sendJson(res, 400, { error: 'Target kamera tidak ditemukan' });
        return;
      }
      target = String(cam.id);
    }

    state.ping = {
      id: state.ping.id + 1,
      target,
      sentAt: Date.now(),
    };
    commitState();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/camera/rename') {
    const cam = findCamera(body.id);
    if (!cam) {
      sendJson(res, 400, { error: 'Kamera tidak ditemukan' });
      return;
    }
    if (typeof body.name === 'string' && body.name.trim()) {
      cam.name = body.name.trim().slice(0, 24);
    }
    if (typeof body.note === 'string') {
      cam.note = body.note.trim().slice(0, 40);
    }
    const saved = saveCameras();
    commitState();
    sendJson(res, 200, { ok: true, saved, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/camera/rotation') {
    const cam = findCamera(body.id);
    if (!cam) {
      sendJson(res, 400, { error: 'Kamera tidak ditemukan' });
      return;
    }
    const rotation = parseRotationInput(body.rotation);
    if (rotation === null) {
      sendJson(res, 400, { error: 'Orientasi harus auto, 0, 90, 180, atau 270' });
      return;
    }
    cam.rotation = rotation;
    const saved = saveCameras();
    commitState();
    sendJson(res, 200, { ok: true, saved, state: getSnapshot() });
    return;
  }

  if (cleanPath === '/api/reset') {
    setPgmIds([]);
    state.prvId = 1;
    clearCue();
    sendJson(res, 200, { ok: true, state: getSnapshot() });
    return;
  }

  sendJson(res, 404, { error: 'Endpoint API tidak ditemukan' });
}

function handleRequest(req, res, isHttps) {
  const baseProto = isHttps ? 'https' : 'http';
  const reqUrl = new URL(req.url || '/', `${baseProto}://localhost`);
  let pathname = '/';
  try {
    pathname = decodeURIComponent(reqUrl.pathname || '/');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('URL tidak valid');
    return;
  }

  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

  if (cleanPath.startsWith('/api/')) {
    handleApi(req, res, cleanPath, reqUrl.searchParams, isHttps);
    return;
  }

  const mappedFile = ROUTE_FILES[cleanPath];
  const relativePath = mappedFile || cleanPath.replace(/^\/+/, '');
  const safePath = path.normalize(path.join(PUBLIC_DIR, relativePath));

  if (safePath !== PUBLIC_DIR && !safePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Akses ditolak');
    return;
  }

  fs.stat(safePath, (err, stats) => {
    if (!err && stats.isFile()) {
      const ext = path.extname(safePath).toLowerCase();
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      };
      if (ext === '.html') {
        headers['Cache-Control'] = 'no-store';
      }
      res.writeHead(200, headers);
      fs.createReadStream(safePath).pipe(res);
      return;
    }

    if (cleanPath === '/obs') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderFallbackPage(
        'OBS Receiver Belum Dibuat',
        'Server WebRTC sudah siap. Buat file <code>public/obs.html</code> pada langkah berikutnya untuk menampilkan video kamera di OBS.'
      ));
      return;
    }

    if (cleanPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderFallbackPage(
        'Local Cue Hub — Dual-Port Siap',
        'Backend Tally &amp; WebRTC aktif. Pastikan file tampilan berada di folder <code>public/</code>.'
      ));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Halaman tidak ditemukan');
  });
}

function loadTlsOptions() {
  if (!fs.existsSync(KEY_PATH) || !fs.existsSync(CERT_PATH)) {
    return { ok: false, reason: 'File key.pem / cert.pem belum ditemukan di ~/local-cue/certs/' };
  }
  try {
    const key = fs.readFileSync(KEY_PATH);
    const cert = fs.readFileSync(CERT_PATH);
    if (!key.length || !cert.length) {
      return { ok: false, reason: 'File key.pem atau cert.pem kosong' };
    }
    return { ok: true, options: { key, cert } };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

const heartbeat = setInterval(() => {
  for (const client of clients) {
    try {
      client.res.write(': ping\n\n');
    } catch {
      clients.delete(client);
    }
  }

  const deadPeers = [];
  for (const [id, peer] of rtcPeers.entries()) {
    try {
      peer.res.write(': ping\n\n');
    } catch {
      deadPeers.push({ id, peer });
    }
  }
  if (deadPeers.length > 0) {
    for (const item of deadPeers) {
      removeRtcPeer(item.id, item.peer, false);
    }
    broadcastState();
  }
}, HEARTBEAT_MS);
heartbeat.unref();

const httpServer = http.createServer((req, res) => handleRequest(req, res, false));

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[ERROR] Port HTTP ${PORT} sudah dipakai aplikasi lain.`);
    console.error('Hentikan server lama dengan Ctrl+C atau jalankan ~/local-cue/start.sh');
    process.exit(1);
  }
  console.error('[ERROR HTTP]', err.message);
  process.exit(1);
});

httpServer.listen(PORT, HOST, () => {
  const ips = getLocalIPs();
  console.log('====================================');
  console.log(' Local Cue & WebRTC Hub (Dual-Port)');
  console.log('====================================');
  console.log(` [HTTP] Hub Utama   : http://127.0.0.1:${PORT}/`);
  console.log(` [HTTP] Sutradara   : http://127.0.0.1:${PORT}/director`);
  console.log(` [HTTP] Multiview   : http://127.0.0.1:${PORT}/multiview`);
  console.log(` [HTTP] OBS Cam 1   : http://127.0.0.1:${PORT}/obs?id=1`);
  if (ips.length > 0) {
    ips.forEach((item) => {
      console.log(` Wi-Fi (${item.name}) : http://${item.address}:${PORT}`);
    });
  } else {
    console.log(' Wi-Fi              : Cek IP HP di Pengaturan Wi-Fi');
  }
  console.log(' API Health         : /api/health');
  console.log(' API RTC Status     : /api/rtc/status');
  console.log(' Data Kamera        : ' + CAMERAS_FILE);
  console.log('------------------------------------');
});

const tls = loadTlsOptions();
if (tls.ok) {
  const httpsServer = https.createServer(tls.options, (req, res) => handleRequest(req, res, true));

  httpsServer.on('error', (err) => {
    httpsEnabled = false;
    if (err.code === 'EADDRINUSE') {
      console.error(`[WARN] Port HTTPS ${HTTPS_PORT} sudah dipakai — server berjalan HTTP saja.`);
    } else {
      console.error(`[WARN] HTTPS gagal aktif: ${err.message}`);
    }
  });

  httpsServer.listen(HTTPS_PORT, HOST, () => {
    httpsEnabled = true;
    const ips = getLocalIPs();
    console.log(`[OK] HTTPS aktif di port ${HTTPS_PORT} (Share Video Kamera):`);
    if (ips.length > 0) {
      ips.forEach((item) => {
        console.log(` Kamera 1 (${item.name}) : https://${item.address}:${HTTPS_PORT}/cam?id=1`);
      });
    } else {
      console.log(` Kamera 1 (lokal) : https://127.0.0.1:${HTTPS_PORT}/cam?id=1`);
    }
    console.log('====================================');
  });
} else {
  console.log(`[INFO] HTTPS nonaktif: ${tls.reason}`);
  console.log('       Server tetap berjalan normal di HTTP.');
  console.log('====================================');
}
