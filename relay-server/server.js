/**
 * scrcpy Relay Server
 * ------------------
 * Bridges the Android device (phone) and the PC client over the internet.
 * Proxies 3 independent channels: video, audio, control.
 *
 * Protocol:
 *   On connect, the client sends a single handshake line:
 *   "<ROLE>:<DEVICE_ID>:<CHANNEL>\n"
 *
 *   ROLE     = "PHONE" or "PC"
 *   DEVICE_ID = unique string identifying the device (e.g. "myphone01")
 *   CHANNEL  = "video", "audio", or "control"
 *
 * Once both PHONE and PC connect on the same DEVICE_ID + CHANNEL,
 * the relay pipes raw bytes between them in both directions.
 */

'use strict';

const net = require('net');
const crypto = require('crypto');

// ─── Configuration ───────────────────────────────────────────────────────────

const CONFIG = {
    port: 8080,               // single port for all channels
    authToken: process.env.RELAY_AUTH_TOKEN || 'changeme-secret-token',
    handshakeTimeout: 15000,  // ms to complete handshake before dropping
    maxDevices: 10,           // max concurrent device sessions
};

// ─── Session Store ────────────────────────────────────────────────────────────

/**
 * sessions = {
 *   "deviceId": {
 *     "video":   { phone: socket|null, pc: socket|null },
 *     "audio":   { phone: socket|null, pc: socket|null },
 *     "control": { phone: socket|null, pc: socket|null },
 *   }
 * }
 */
const sessions = {};

const VALID_CHANNELS = ['video', 'audio', 'control'];
const VALID_ROLES    = ['PHONE', 'PC'];

// ─── Logging ─────────────────────────────────────────────────────────────────

function log(level, msg, extra = '') {
    const ts = new Date().toISOString();
    console.log(`[${ts}] [${level.toUpperCase()}] ${msg} ${extra}`);
}

function logInfo(msg, extra)  { log('info',  msg, extra); }
function logWarn(msg, extra)  { log('warn',  msg, extra); }
function logError(msg, extra) { log('error', msg, extra); }

// ─── Session Helpers ──────────────────────────────────────────────────────────

function getOrCreateSession(deviceId) {
    if (!sessions[deviceId]) {
        sessions[deviceId] = {
            video:   { phone: null, pc: null },
            audio:   { phone: null, pc: null },
            control: { phone: null, pc: null },
            createdAt: Date.now(),
        };
        logInfo(`Session created for device: ${deviceId}`);
    }
    return sessions[deviceId];
}

function cleanupSession(deviceId) {
    const session = sessions[deviceId];
    if (!session) return;

    // Close any remaining open sockets in this session
    for (const channel of VALID_CHANNELS) {
        const ch = session[channel];
        if (ch.phone && !ch.phone.destroyed) ch.phone.destroy();
        if (ch.pc   && !ch.pc.destroyed)    ch.pc.destroy();
    }

    delete sessions[deviceId];
    logInfo(`Session removed for device: ${deviceId}`);
}

function countActiveSessions() {
    return Object.keys(sessions).length;
}

// ─── Piping ───────────────────────────────────────────────────────────────────

/**
 * Pipe two sockets together bidirectionally.
 * When one side closes, the other side is also closed.
 */
function pipeSockets(socketA, socketB, deviceId, channel) {
    logInfo(`Piping started: ${deviceId}/${channel}`);

    socketA.pipe(socketB);
    socketB.pipe(socketA);

    function onEnd(role) {
        return () => {
            logInfo(`Socket closed (${role}): ${deviceId}/${channel}`);
            // Unpipe to avoid errors
            socketA.unpipe(socketB);
            socketB.unpipe(socketA);

            // Close both sides
            if (!socketA.destroyed) socketA.destroy();
            if (!socketB.destroyed) socketB.destroy();

            // Check if entire session is done
            const session = sessions[deviceId];
            if (session) {
                const allClosed = VALID_CHANNELS.every(ch => {
                    const c = session[ch];
                    return (!c.phone || c.phone.destroyed) &&
                           (!c.pc   || c.pc.destroyed);
                });
                if (allClosed) {
                    cleanupSession(deviceId);
                }
            }
        };
    }

    function onError(role) {
        return (err) => {
            logWarn(`Socket error (${role}): ${deviceId}/${channel} — ${err.message}`);
        };
    }

    socketA.on('close', onEnd('phone'));
    socketB.on('close', onEnd('pc'));
    socketA.on('error', onError('phone'));
    socketB.on('error', onError('pc'));
}

// ─── Handshake Parser ─────────────────────────────────────────────────────────

/**
 * Reads the first line from the socket to get the handshake.
 * Format: "TOKEN:ROLE:DEVICE_ID:CHANNEL\n"
 * Returns { role, deviceId, channel } or null on failure.
 */
function readHandshake(socket, callback) {
    let buffer = '';
    const timer = setTimeout(() => {
        logWarn('Handshake timeout', socket.remoteAddress);
        socket.destroy();
    }, CONFIG.handshakeTimeout);

    socket.setEncoding('utf8');

    function onData(data) {
        buffer += data;
        const newlineIdx = buffer.indexOf('\n');
        if (newlineIdx === -1) {
            // Haven't received full line yet
            if (buffer.length > 256) {
                // Too long, reject
                clearTimeout(timer);
                socket.removeListener('data', onData);
                socket.destroy();
            }
            return;
        }

        // Got a full line
        clearTimeout(timer);
        socket.removeListener('data', onData);

        // Switch back to binary mode for raw stream proxying
        socket.setEncoding(null);

        const line = buffer.substring(0, newlineIdx).trim();
        const parts = line.split(':');

        if (parts.length !== 4) {
            logWarn(`Invalid handshake format from ${socket.remoteAddress}: "${line}"`);
            socket.destroy();
            return;
        }

        const [token, role, deviceId, channel] = parts;

        // Validate auth token
        if (token !== CONFIG.authToken) {
            logWarn(`Invalid auth token from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        // Validate role
        if (!VALID_ROLES.includes(role)) {
            logWarn(`Invalid role "${role}" from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        // Validate channel
        if (!VALID_CHANNELS.includes(channel)) {
            logWarn(`Invalid channel "${channel}" from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        // Validate device ID (alphanumeric + dash/underscore only)
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId)) {
            logWarn(`Invalid device ID "${deviceId}" from ${socket.remoteAddress}`);
            socket.destroy();
            return;
        }

        callback({ token, role, deviceId, channel });
    }

    socket.on('data', onData);

    socket.on('error', (err) => {
        clearTimeout(timer);
        logWarn(`Handshake socket error: ${err.message}`);
    });
}

// ─── Connection Handler ───────────────────────────────────────────────────────

function handleConnection(socket) {
    logInfo(`New connection from ${socket.remoteAddress}:${socket.remotePort}`);

    // Set socket options for low latency (important for control channel)
    socket.setNoDelay(true);
    socket.setTimeout(0); // no idle timeout once connected

    readHandshake(socket, ({ role, deviceId, channel }) => {
        logInfo(`Handshake OK: role=${role} device=${deviceId} channel=${channel}`,
                `from ${socket.remoteAddress}`);

        // Check session limit
        if (!sessions[deviceId] && countActiveSessions() >= CONFIG.maxDevices) {
            logWarn(`Max sessions reached, rejecting device: ${deviceId}`);
            socket.destroy();
            return;
        }

        const session = getOrCreateSession(deviceId);
        const ch = session[channel];
        const roleKey = role === 'PHONE' ? 'phone' : 'pc';
        const peerKey = role === 'PHONE' ? 'pc' : 'phone';

        // If this role is already registered for this channel, reject duplicate
        if (ch[roleKey] && !ch[roleKey].destroyed) {
            logWarn(`Duplicate ${role} connection for ${deviceId}/${channel}`);
            socket.destroy();
            return;
        }

        // Register this socket
        ch[roleKey] = socket;
        logInfo(`Registered ${role} for ${deviceId}/${channel}`);

        // Send acknowledgment back to the connecting party
        // so they know registration succeeded
        socket.write('OK\n');

        // Handle premature disconnect (before pairing)
        socket.once('close', () => {
            if (ch[roleKey] === socket) {
                ch[roleKey] = null;
                logInfo(`${role} disconnected before pairing: ${deviceId}/${channel}`);

                // Check if session is now completely empty
                const allEmpty = VALID_CHANNELS.every(c => {
                    return !sessions[deviceId]?.[c]?.phone &&
                           !sessions[deviceId]?.[c]?.pc;
                });
                if (allEmpty && sessions[deviceId]) {
                    cleanupSession(deviceId);
                }
            }
        });

        // Check if the peer is already waiting — if so, start piping
        if (ch[peerKey] && !ch[peerKey].destroyed) {
            logInfo(`Both sides ready, starting pipe: ${deviceId}/${channel}`);

            // Remove the premature-close handler since we're now piping
            socket.removeAllListeners('close');
            ch[peerKey].removeAllListeners('close');

            if (role === 'PHONE') {
                pipeSockets(socket, ch[peerKey], deviceId, channel);
            } else {
                pipeSockets(ch[peerKey], socket, deviceId, channel);
            }
        } else {
            logInfo(`Waiting for peer (${peerKey}) on ${deviceId}/${channel}`);
        }
    });
}

// ─── Status Server (port 8083) ────────────────────────────────────────────────

/**
 * Simple HTTP status endpoint so you can check relay health.
 * GET http://your-server:8083/status
 */
const http = require('http');
const statusServer = http.createServer((req, res) => {
    if (req.url === '/status') {
        const status = {
            uptime: process.uptime(),
            activeSessions: countActiveSessions(),
            sessions: Object.keys(sessions).map(id => ({
                deviceId: id,
                channels: VALID_CHANNELS.map(ch => ({
                    name: ch,
                    phoneConnected: !!(sessions[id][ch].phone && !sessions[id][ch].phone.destroyed),
                    pcConnected:    !!(sessions[id][ch].pc    && !sessions[id][ch].pc.destroyed),
                })),
                age: Math.round((Date.now() - sessions[id].createdAt) / 1000) + 's',
            })),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status, null, 2));
    } else {
        res.writeHead(404);
        res.end('Not found');
    }
});

// ─── Main Server ──────────────────────────────────────────────────────────────

const server = net.createServer(handleConnection);

server.on('error', (err) => {
    logError(`Server error: ${err.message}`);
});

server.listen(CONFIG.port, '0.0.0.0', () => {
    logInfo(`scrcpy Relay Server listening on port ${CONFIG.port}`);
    logInfo(`Auth token: ${CONFIG.authToken}`);
    logInfo(`Max devices: ${CONFIG.maxDevices}`);
});

statusServer.listen(8083, '0.0.0.0', () => {
    logInfo(`Status server listening on port 8083`);
});

// ─── Graceful Shutdown ────────────────────────────────────────────────────────

process.on('SIGTERM', () => {
    logInfo('SIGTERM received, shutting down...');
    server.close(() => {
        logInfo('All connections closed');
        process.exit(0);
    });
});

process.on('uncaughtException', (err) => {
    logError(`Uncaught exception: ${err.message}`, err.stack);
});

process.on('unhandledRejection', (reason) => {
    logError(`Unhandled rejection: ${reason}`);
});
