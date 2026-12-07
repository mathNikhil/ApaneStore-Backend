// src/services/wa.session.service.js
// Manages per-store WhatsApp personal sessions via Baileys

const {
  default: makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const qrcode   = require('qrcode');
const path     = require('path');
const fs       = require('fs');
const db       = require('../config/database');

const SESSION_DIR = path.join(__dirname, '../../sessions');
if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
// Restrict sessions directory to owner (app process) only — creds.json files
// contain WhatsApp session private keys; world-readable would let any process
// on the same box hijack any store's WhatsApp account.
try { fs.chmodSync(SESSION_DIR, 0o700); } catch (_) { /* non-fatal — log silently */ }

// In-memory socket map  storeId → socket
const sockets = new Map();
// In-memory QR map  storeId → base64 qr image (latest)
const qrCache = new Map();
// One pending reconnect timer and one retry counter per store
const reconnectTimers = new Map();
const retryCount = new Map();

// WhatsApp rejects clients that announce an old WhatsApp-Web version (error 405).
// The version bundled in the installed Baileys goes stale, so we ask for the current one
// (cached 6h). If the lookup fails we use a known-good version, never the stale bundled one.
const FALLBACK_WA_VERSION = [2, 3000, 1057620564];
let waVersionCache = null; // { version, at }
async function getWaVersion() {
  if (waVersionCache && Date.now() - waVersionCache.at < 6 * 3600 * 1000) return waVersionCache.version;
  let version = null;
  try {
    const r = await fetchLatestBaileysVersion();
    if (r && r.isLatest && Array.isArray(r.version) && r.version.length === 3) version = r.version;
  } catch (_) { /* fall through to fallback */ }
  if (!version) version = FALLBACK_WA_VERSION;
  waVersionCache = { version, at: Date.now() };
  console.log(`[WA-Session] Using WhatsApp Web version ${version.join('.')}`);
  return version;
}

// Fully release a socket: stop its listeners and close its connection.
// Without this, every reconnect left a dead socket (timers, buffers) in memory.
function disposeSocket(sock) {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch (_) {}
  try { sock.end(undefined); } catch (_) {}
}

// ─── Create / restore a session ─────────────────────────────────────────────
async function createSession(storeId, { onQR, onReady, onDisconnect } = {}) {
  // If socket already exists and is connected, don't create a new one
  const existingSocket = sockets.get(String(storeId));
  if (existingSocket && (existingSocket.user || existingSocket.authState?.creds?.me)) {
    console.log(`[WA-Session] Store ${storeId} already connected — skipping createSession`);
    onReady && onReady(existingSocket.user?.id?.split(':')[0]);
    return;
  }

  // A half-open socket for this store is being replaced: close it first, and cancel any pending retry
  if (existingSocket) { sockets.delete(String(storeId)); disposeSocket(existingSocket); }
  clearTimeout(reconnectTimers.get(String(storeId)));
  reconnectTimers.delete(String(storeId));

  const sessionPath = path.join(SESSION_DIR, `tenant_${storeId}`);
  if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });
  try { fs.chmodSync(sessionPath, 0o700); } catch (_) { /* non-fatal */ }
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

  const waVersion = await getWaVersion();
  const sock = makeWASocket({
    auth: state,
    version: waVersion,
    printQRInTerminal: false,
    browser: ['AapnaEstore', 'Chrome', '24.0'],
    connectTimeoutMs: 20000,
  });

  sockets.set(String(storeId), sock);

  sock.ev.on('creds.update', async () => {
    console.log(`[WA-Creds] Store ${storeId} — saving credentials to disk`);
    await saveCreds();
    console.log(`[WA-Creds] Store ${storeId} — saved, creds.json exists:`, require('fs').existsSync(require('path').join(SESSION_DIR, 'tenant_' + storeId, 'creds.json')));
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      const qrImage = await qrcode.toDataURL(qr);
      qrCache.set(String(storeId), qrImage);
      onQR && onQR(qrImage);
    }

    // Events from a socket that has already been replaced must not act on the store
    if (sockets.get(String(storeId)) !== sock) return;

    if (connection === 'open') {
      retryCount.delete(String(storeId));
      const phone = sock.user?.id?.split(':')[0] || null;
      // Force save credentials to disk immediately
      await saveCreds();
      await db.query(
        `INSERT INTO wa_config (tenant_id, mode, session_exists, session_phone, is_active, gap_seconds)
         VALUES ($2, 'personal', true, $1, true, 2)
         ON CONFLICT (tenant_id) DO UPDATE SET
           session_exists=true, session_phone=$1, is_active=true, updated_at=NOW()`,
        [phone, storeId]
      );
      qrCache.delete(String(storeId));
      console.log(`[WA-Session] Store ${storeId} connected — ${phone}, creds saved`);
      onReady && onReady(phone);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      console.log(`[WA-Session] Store ${storeId} closed — code=${code} msg=${lastDisconnect?.error?.message} data=${JSON.stringify(lastDisconnect?.error?.data || null)}`);
      sockets.delete(String(storeId));
      disposeSocket(sock);

      if (loggedOut) {
        fs.rmSync(sessionPath, { recursive: true, force: true });
        await db.query(
          `UPDATE wa_config SET session_exists=false, session_phone=NULL, is_active=false, updated_at=NOW()
           WHERE tenant_id=$1`,
          [storeId]
        );
        onDisconnect && onDisconnect('logged_out');
      } else {
        // Only auto-reconnect if session was authenticated (not a QR timeout)
        const wasAuthenticated = fs.existsSync(path.join(sessionPath, 'creds.json'));
        if (wasAuthenticated) {
          // Back off 5s, 10s, 20s ... up to 5 minutes; one timer per store
          const n = (retryCount.get(String(storeId)) || 0) + 1;
          retryCount.set(String(storeId), n);
          const delay = Math.min(5000 * Math.pow(2, n - 1), 5 * 60 * 1000);
          console.log(`[WA-Session] Store ${storeId} retry #${n} in ${Math.round(delay / 1000)}s`);
          clearTimeout(reconnectTimers.get(String(storeId)));
          reconnectTimers.set(String(storeId), setTimeout(() => {
            reconnectTimers.delete(String(storeId));
            createSession(storeId, {
              onReady: (phone) => console.log(`[WA-Session] Store ${storeId} reconnected — ${phone}`),
              onDisconnect,
            });
          }, delay));
        } else {
          console.log(`[WA-Session] Store ${storeId} QR timeout — not reconnecting`);
        }
      }
    }
  });

  return sock;
}

// ─── Get active socket ───────────────────────────────────────────────────────
function getSocket(storeId) {
  return sockets.get(String(storeId)) || null;
}

function getQR(storeId) {
  return qrCache.get(String(storeId)) || null;
}

function isConnected(storeId) {
  const sock = sockets.get(String(storeId));
  if (!sock) return false;
  // Check if socket has an authenticated user — more reliable than WS readyState
  return !!(sock.user || sock.authState?.creds?.me);
}

// ─── Disconnect and wipe session ────────────────────────────────────────────
async function disconnectSession(storeId) {
  clearTimeout(reconnectTimers.get(String(storeId)));
  reconnectTimers.delete(String(storeId));
  retryCount.delete(String(storeId));
  const sock = sockets.get(String(storeId));
  if (sock) {
    try { await sock.logout(); } catch (_) {}
    sockets.delete(String(storeId));
    disposeSocket(sock);
  }
  const sessionPath = path.join(SESSION_DIR, `tenant_${storeId}`);
  fs.rmSync(sessionPath, { recursive: true, force: true });
  await db.query(
    `UPDATE wa_config SET session_exists=false, session_phone=NULL, is_active=false, updated_at=NOW()
     WHERE tenant_id=$1`,
    [storeId]
  );
}

// ─── On server restart: restore all saved sessions ──────────────────────────
async function restoreAllSessions() {
  if (!fs.existsSync(SESSION_DIR)) return;
  const dirs = fs.readdirSync(SESSION_DIR).filter(d => d.startsWith('tenant_'));
  for (const dir of dirs) {
    const storeId = dir.replace('tenant_', '');
    console.log(`[WA-Session] Restoring store ${storeId}`);
    await createSession(storeId, {
      onReady: (phone) => console.log(`[WA-Session] Store ${storeId} restored — ${phone}`),
    });
  }
}

module.exports = { createSession, getSocket, getQR, isConnected, disconnectSession, restoreAllSessions };
