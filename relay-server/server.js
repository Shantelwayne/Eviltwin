/**
 * scrcpy Relay Server — TLS/HTTPS Edition
 * ----------------------------------------
 * All connections are TLS encrypted (port 8443).
 * HTTPS status dashboard on port 8444.
 *
 * Protocol (over TLS):
 *   On connect, client sends a single handshake line:
 *   "TOKEN:ROLE:DEVICE_ID:CHANNEL\n"
 *
 *   TOKEN     = shared secret (RELAY_AUTH_TOKEN env var)
 *   ROLE      = "PHONE" or "PC"
 *   DEVICE_ID = unique string identifying the device (e.g. "myphone01")
 *   CHANNEL   = "video", "audio", or "control"
 *
 * TLS Certificates:
 *   - Production:  use Let's Encrypt (see README)
 *   - Development: auto-generated self-signed cert (stored in ./certs/)
 *
 * Environment variables:
 *   RELAY_AUTH_TOKEN  — shared secret (default: changeme-secret-token)
 *   RELAY_PORT        — TLS relay port (default: 8443)
 *   STATUS_PORT       — HTTPS status port (default: 8444)
 *   TLS_CERT          — path to TLS certificate (default: ./certs/cert.pem)
 *   TLS_KEY           — path to TLS private key (default: ./certs/key.pem)
 *   MAX_DEVICES       — max concurrent sessions (default: 10)
 */

'use strict';

const tls      = require('tls');
const https    = require('https');
const fs       = require('fs');
const path     = require('path');
const crypto   = require('crypto');
const { execSync } = require('child_process');

// ─── Configuration ────────────────────────────────────────────────────────────

const CONFIG = {
    port:             parseInt(process.env.RELAY_PORT)  || 8443,
    statusPort:       parseInt(process.env.STATUS_PORT) || 8444,
    authToken:        process.env.RELAY_AUTH_TOKEN      || 'changeme-secret-token',
    certPath:         process.env.TLS_CERT              || path.join(__dirname, 'certs', 'cert.pem'),
    keyPath:          process.env.TLS_KEY               || path.join(__dirname, 'certs', 'key.pem'),
    handshakeTimeout: 15000,
    maxDevices:       parseInt(process.env.MAX_DEVICES) || 10,
};

// ─── TLS Certificate Setup ────────────────────────────────────────────────────

/**
 * Generate a self-signed certificate for development/testing.
 * On production, replace with Let's Encrypt certs.
 */
function ensureCertificates() {
    const certDir = path.dirname(CONFIG.certPath);

    if (!fs.existsSync(certDir)) {
        fs.mkdirSync(certDir, { recursive: true });
        logInfo('Created certs directory');
    }

    if (fs.existsSync(CONFIG.certPath) && fs.existsSync(CONFIG.keyPath)) {
        logInfo('TLS certificates found');
        return;
    }

    logInfo('Generating self-signed TLS certificate...');
    try {
        execSync(
            `openssl req -x509 -newkey rsa:4096 -keyout "${CONFIG.keyPath}" ` +
            `-out "${CONFIG.certPath}" -days 365 -nodes ` +
            `-subj "/C=US/ST=Research/L=Lab/O=ScrcpyRelay/CN=localhost"`,
            { stdio: 'pipe' }
        );
        logInfo('Self-signed certificate generated (valid 365 days)');
        logInfo('For production, replace with Let\'s Encrypt certificates');
    } catch (err) {
        logError('Failed to generate certificate. Install openssl or provide certs manually.');
        logError(`Expected at: ${CONFIG.certPath} and ${CONFIG.keyPath}`);
        process.exit(1);
    }
}

function loadTlsContext() {
    try {
        return {
            key:  fs.readFileSync(CONFIG.keyPath),
            cert: fs.readFileSync(CONFIG.certPath),
            // Require TLS 1.2 minimum for security
            minVersion: 'TLSv1.2',
        };
    } catch (err) {
        logError(`Cannot read TLS files: ${err.message}`);
        process.exit(1);
    }
}

// ─── Session Store ────────────────────────────────────────────────────────────

/**
 * sessions = {
 *   "deviceId": {
 *     video:   { phone: socket|null, pc: socket|null },
 *     audio:   { phone: socket|null, pc: socket|null },
 *     control: { phone: socket|null, pc: socket|null },
 *     createdAt: timestamp,
 *     bytesRelayed: { video: 0, audio: 0, control: 0 }
 *   }
 * }
 */
const sessions = {};

const VALID_CHANNELS = ['video', 'audio', 'control'];
const VALID_ROLES    = ['PHONE', 'PC'];

// ─── Logging ──────────────────────────────────────────────────────────────────

function log(level, msg, extra = '') {
    const ts = new Date().toISOString();
    console.log(`[${ts}] [${level.toUpperCase().padEnd(5)}] ${msg} ${extra}`);
}
function logInfo(msg, extra)  { log('INFO',  msg, extra || ''); }
function logWarn(msg, extra)  { log('WARN',  msg, extra || ''); }
function logError(msg, extra) { log('ERROR', msg, extra || ''); }

// ─── Session Helpers ──────────────────────────────────────────────────────────

function getOrCreateSession(deviceId) {
    if (!sessions[deviceId]) {
        sessions[deviceId] = {
            video:   { phone: null, pc: null },
            audio:   { phone: null, pc: null },
            control: { phone: null, pc: null },
            createdAt: Date.now(),
            bytesRelayed: { video: 0, audio: 0, control: 0 },
        };
        logInfo(`Session created: ${deviceId}`);
    }
    return sessions[deviceId];
}

function cleanupSession(deviceId) {
    const session = sessions[deviceId];
    if (!session) return;

    for (const ch of VALID_CHANNELS) {
        const c = session[ch];
        if (c.phone && !c.phone.destroyed) c.phone.destroy();
        if (c.pc    && !c.pc.destroyed)    c.pc.destroy();
    }

    delete sessions[deviceId];
    logInfo(`Session removed: ${deviceId}`);
}

function countActiveSessions() {
    return Object.keys(sessions).length;
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// ─── Bidirectional Pipe ───────────────────────────────────────────────────────

function pipeSockets(phoneSocket, pcSocket, deviceId, channel) {
    logInfo(`Pipe started: ${deviceId}/${channel}`);

    const session = sessions[deviceId];

    // Track bytes for stats
    phoneSocket.on('data', (chunk) => {
        if (session) session.bytesRelayed[channel] += chunk.length;
    });

    phoneSocket.pipe(pcSocket);
    pcSocket.pipe(phoneSocket);

    function teardown(from) {
        return () => {
            logInfo(`Pipe closed (${from}): ${deviceId}/${channel}`);
            phoneSocket.unpipe(pcSocket);
            pcSocket.unpipe(phoneSocket);
            if (!phoneSocket.destroyed) phoneSocket.destroy();
            if (!pcSocket.destroyed)    pcSocket.destroy();

            // If all channels are gone, clean up the session
            if (sessions[deviceId]) {
                const allDone = VALID_CHANNELS.every(ch => {
                    const c = sessions[deviceId][ch];
                    return (!c.phone || c.phone.destroyed) &&
                           (!c.pc   || c.pc.destroyed);
                });
                if (allDone) cleanupSession(deviceId);
            }
        };
    }

    phoneSocket.on('close', teardown('phone'));
    pcSocket.on('close',    teardown('pc'));
    phoneSocket.on('error', (e) => logWarn(`Phone socket error ${deviceId}/${channel}: ${e.message}`));
    pcSocket.on('error',    (e) => logWarn(`PC socket error ${deviceId}/${channel}: ${e.message}`));
}

// ─── Handshake Parser ─────────────────────────────────────────────────────────

function readHandshake(socket, callback) {
    let buffer = '';

    const timer = setTimeout(() => {
        logWarn(`Handshake timeout: ${socket.remoteAddress}`);
        socket.destroy();
    }, CONFIG.handshakeTimeout);

    socket.setEncoding('utf8');

    function onData(data) {
        buffer += data;
        const idx = buffer.indexOf('\n');
        if (idx === -1) {
            if (buffer.length > 512) {
                clearTimeout(timer);
                socket.removeListener('data', onData);
                socket.destroy();
            }
            return;
        }

        clearTimeout(timer);
        socket.removeListener('data', onData);

        // Switch back to binary (raw bytes) for stream proxying
        socket.setEncoding(null);

        const line   = buffer.substring(0, idx).trim();
        const parts  = line.split(':');

        if (parts.length !== 4) {
            logWarn(`Bad handshake from ${socket.remoteAddress}: "${line}"`);
            socket.destroy();
            return;
        }

        const [token, role, deviceId, channel] = parts;

        // Auth
        if (!crypto.timingSafeEqual(
            Buffer.from(token),
            Buffer.from(CONFIG.authToken)
        )) {
            logWarn(`Bad auth token from ${socket.remoteAddress}`);
            socket.write('ERR:AUTH\n');
            socket.destroy();
            return;
        }

        if (!VALID_ROLES.includes(role)) {
            logWarn(`Bad role "${role}" from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        if (!VALID_CHANNELS.includes(channel)) {
            logWarn(`Bad channel "${channel}" from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId)) {
            logWarn(`Bad deviceId "${deviceId}" from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        callback({ role, deviceId, channel });
    }

    socket.on('data', onData);
    socket.on('error', (err) => {
        clearTimeout(timer);
        logWarn(`Handshake error: ${err.message}`);
    });
}

// ─── Connection Handler ───────────────────────────────────────────────────────

function handleConnection(socket) {
    const peer = `${socket.remoteAddress}:${socket.remotePort}`;
    logInfo(`New TLS connection from ${peer}`);

    socket.setNoDelay(true);   // low latency for control messages
    socket.setTimeout(0);      // no idle timeout once streaming

    readHandshake(socket, ({ role, deviceId, channel }) => {
        logInfo(`Handshake OK [${role}] ${deviceId}/${channel} from ${peer}`);

        // Session limit check
        if (!sessions[deviceId] && countActiveSessions() >= CONFIG.maxDevices) {
            logWarn(`Max sessions (${CONFIG.maxDevices}) reached, rejecting ${deviceId}`);
            socket.write('ERR:FULL\n');
            socket.destroy();
            return;
        }

        const session = getOrCreateSession(deviceId);
        const ch      = session[channel];
        const selfKey = role === 'PHONE' ? 'phone' : 'pc';
        const peerKey = role === 'PHONE' ? 'pc' : 'phone';

        // Reject duplicate connections for same role+channel
        if (ch[selfKey] && !ch[selfKey].destroyed) {
            logWarn(`Duplicate ${role} for ${deviceId}/${channel}`);
            socket.write('ERR:DUP\n');
            socket.destroy();
            return;
        }

        // Register this socket
        ch[selfKey] = socket;
        logInfo(`Registered ${role} for ${deviceId}/${channel}`);

        // Acknowledge registration
        socket.write('OK\n');

        // Handle disconnect before peer arrives
        socket.once('close', () => {
            if (ch[selfKey] === socket) {
                ch[selfKey] = null;
                logInfo(`${role} left before pairing: ${deviceId}/${channel}`);
                // Clean up if session is now completely empty
                const isEmpty = VALID_CHANNELS.every(c => {
                    const s = sessions[deviceId]?.[c];
                    return !s?.phone && !s?.pc;
                });
                if (isEmpty && sessions[deviceId]) {
                    cleanupSession(deviceId);
                }
            }
        });

        // If peer is ready, start piping immediately
        if (ch[peerKey] && !ch[peerKey].destroyed) {
            logInfo(`Both sides ready — piping: ${deviceId}/${channel}`);
            socket.removeAllListeners('close');
            ch[peerKey].removeAllListeners('close');

            const phoneSocket = role === 'PHONE' ? socket : ch[peerKey];
            const pcSocket    = role === 'PC'    ? socket : ch[peerKey];
            pipeSockets(phoneSocket, pcSocket, deviceId, channel);
        } else {
            logInfo(`Waiting for peer on ${deviceId}/${channel}...`);
        }
    });
}

// ─── HTTPS Status Dashboard ───────────────────────────────────────────────────

function buildStatusHandler(tlsContext) {
    return https.createServer(tlsContext, (req, res) => {
        // CORS headers so a browser dashboard can query this
        res.setHeader('Access-Control-Allow-Origin', '*');

        if (req.method === 'GET' && req.url === '/status') {
            const data = {
                ok: true,
                uptime:         Math.round(process.uptime()) + 's',
                activeSessions: countActiveSessions(),
                maxSessions:    CONFIG.maxDevices,
                sessions: Object.keys(sessions).map(id => {
                    const s = sessions[id];
                    return {
                        deviceId: id,
                        age: Math.round((Date.now() - s.createdAt) / 1000) + 's',
                        channels: VALID_CHANNELS.map(ch => ({
                            name:          ch,
                            phoneOnline:   !!(s[ch].phone && !s[ch].phone.destroyed),
                            pcOnline:      !!(s[ch].pc    && !s[ch].pc.destroyed),
                            bytesRelayed:  formatBytes(s.bytesRelayed[ch]),
                        })),
                    };
                }),
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data, null, 2));

        } else if (req.method === 'GET' && req.url === '/') {
            // Simple HTML dashboard
            const rows = Object.keys(sessions).map(id => {
                const s = sessions[id];
                const age = Math.round((Date.now() - s.createdAt) / 1000);
                const channelStatus = VALID_CHANNELS.map(ch => {
                    const phone = s[ch].phone && !s[ch].phone.destroyed ? '🟢' : '🔴';
                    const pc    = s[ch].pc    && !s[ch].pc.destroyed    ? '🟢' : '🔴';
                    return `${ch}: phone${phone} pc${pc} (${formatBytes(s.bytesRelayed[ch])})`;
                }).join(' | ');
                return `<tr><td>${id}</td><td>${age}s</td><td>${channelStatus}</td></tr>`;
            }).join('');

            const html = `<!DOCTYPE html>
<html>
<head>
  <title>scrcpy Relay Status</title>
  <meta http-equiv="refresh" content="5">
  <style>
    body { font-family: monospace; background: #111; color: #eee; padding: 20px; }
    h1   { color: #4af; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #333; padding: 8px 12px; text-align: left; }
    th { background: #222; color: #4af; }
    tr:nth-child(even) { background: #1a1a1a; }
    .stat { display: inline-block; margin: 0 20px 15px 0; }
    .stat span { font-size: 2em; color: #4af; }
  </style>
</head>
<body>
  <h1>🖥️ scrcpy Relay Server</h1>
  <div>
    <div class="stat">Uptime: <span>${Math.round(process.uptime())}s</span></div>
    <div class="stat">Active Sessions: <span>${countActiveSessions()}/${CONFIG.maxDevices}</span></div>
  </div>
  <table>
    <tr><th>Device ID</th><th>Age</th><th>Channels</th></tr>
    ${rows || '<tr><td colspan="3" style="color:#666">No active sessions</td></tr>'}
  </table>
  <p style="color:#555; font-size:0.8em">Auto-refreshes every 5 seconds</p>
</body>
</html>`;
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(html);

        } else {
            res.writeHead(404);
            res.end('Not found');
        }
    });
}

// ─── Boot Sequence ────────────────────────────────────────────────────────────

function main() {
    logInfo('=== scrcpy Relay Server (TLS) ===');

    // Step 1: Ensure we have TLS certs
    ensureCertificates();
    const tlsContext = loadTlsContext();

    // Step 2: Start TLS relay server (phone <-> PC streams)
    const relayServer = tls.createServer(tlsContext, handleConnection);

    relayServer.on('error', (err) => {
        logError(`Relay server error: ${err.message}`);
    });

    relayServer.listen(CONFIG.port, '0.0.0.0', () => {
        logInfo(`TLS relay  listening on port ${CONFIG.port}`);
        logInfo(`Auth token: ${CONFIG.authToken}`);
    });

    // Step 3: Start HTTPS status dashboard
    const statusServer = buildStatusHandler(tlsContext);

    statusServer.on('error', (err) => {
        logError(`Status server error: ${err.message}`);
    });

    statusServer.listen(CONFIG.statusPort, '0.0.0.0', () => {
        logInfo(`HTTPS status dashboard: https://YOUR_SERVER_IP:${CONFIG.statusPort}`);
    });

    // Step 4: Graceful shutdown
    process.on('SIGTERM', () => {
        logInfo('SIGTERM — shutting down gracefully...');
        relayServer.close(() => {
            statusServer.close(() => {
                logInfo('Shutdown complete');
                process.exit(0);
            });
        });
    });

    process.on('uncaughtException',  (err) => logError(`Uncaught: ${err.message}`, err.stack));
    process.on('unhandledRejection', (r)   => logError(`Unhandled rejection: ${r}`));
}

main();
