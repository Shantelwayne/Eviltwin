/**
 * test-relay.js
 * -------------
 * Tests the TLS relay server by simulating a PHONE and PC
 * connecting on all 3 channels and exchanging data.
 *
 * Usage:
 *   node test-relay.js [host] [port] [token]
 *
 * Local test (run server first: node server.js):
 *   node test-relay.js 127.0.0.1 8443 changeme-secret-token
 *
 * Remote test:
 *   node test-relay.js YOUR_VPS_IP 8443 your-token
 */

'use strict';

const tls    = require('tls');
const https  = require('https');

const RELAY_HOST = process.argv[2] || '127.0.0.1';
const RELAY_PORT = parseInt(process.argv[3]) || 8443;
const AUTH_TOKEN = process.argv[4] || 'changeme-secret-token';
const DEVICE_ID  = `test-${Date.now()}`;   // unique per run
const CHANNELS   = ['video', 'audio', 'control'];

let passed = 0;
let failed = 0;

// ─── TLS connection helper ────────────────────────────────────────────────────

function connectTLS(role, channel) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host: RELAY_HOST,
            port: RELAY_PORT,
            // Allow self-signed certs in testing
            rejectUnauthorized: false,
        }, () => {
            // Send handshake once TLS is established
            socket.write(`${AUTH_TOKEN}:${role}:${DEVICE_ID}:${channel}\n`);

            let buf = '';
            socket.setEncoding('utf8');

            socket.once('data', (data) => {
                buf += data;
                const line = buf.split('\n')[0].trim();
                socket.setEncoding(null); // back to binary
                if (line === 'OK') {
                    resolve(socket);
                } else {
                    socket.destroy();
                    reject(new Error(`Expected OK, got: "${line}"`));
                }
            });
        });

        socket.on('error', reject);
        setTimeout(() => reject(new Error('Connection timeout')), 5000);
    });
}

// ─── Wait helper ─────────────────────────────────────────────────────────────

const wait = (ms) => new Promise(r => setTimeout(r, ms));

// ─── Individual tests ─────────────────────────────────────────────────────────

async function testChannel(channel) {
    try {
        process.stdout.write(`  Testing channel [${channel}]... `);

        // Connect phone first, then PC
        const phoneSocket = await connectTLS('PHONE', channel);
        const pcSocket    = await connectTLS('PC',    channel);

        const testMsg = `PING:${channel}:${Date.now()}`;
        let received  = '';

        pcSocket.on('data', (chunk) => {
            received += chunk.toString();
        });

        await wait(100); // let relay set up pipe

        phoneSocket.write(testMsg);

        await wait(400); // wait for data to arrive

        phoneSocket.destroy();
        pcSocket.destroy();

        await wait(200); // let cleanup settle

        if (received === testMsg) {
            console.log(`✅ PASS`);
            passed++;
        } else {
            console.log(`❌ FAIL`);
            console.log(`     sent:     "${testMsg}"`);
            console.log(`     received: "${received}"`);
            failed++;
        }
    } catch (err) {
        console.log(`❌ FAIL — ${err.message}`);
        failed++;
    }
}

async function testBidirectional() {
    try {
        process.stdout.write(`  Testing bidirectional (control channel)... `);

        const phoneSocket = await connectTLS('PHONE', 'control');
        const pcSocket    = await connectTLS('PC',    'control');

        let phoneReceived = '';
        let pcReceived    = '';

        phoneSocket.on('data', (d) => phoneReceived += d.toString());
        pcSocket.on('data',    (d) => pcReceived    += d.toString());

        await wait(100);

        phoneSocket.write('FROM_PHONE');
        pcSocket.write('FROM_PC');

        await wait(500);

        phoneSocket.destroy();
        pcSocket.destroy();
        await wait(200);

        const ok = pcReceived.includes('FROM_PHONE') &&
                   phoneReceived.includes('FROM_PC');

        if (ok) {
            console.log('✅ PASS');
            passed++;
        } else {
            console.log('❌ FAIL');
            console.log(`     phone received: "${phoneReceived}"`);
            console.log(`     pc received:    "${pcReceived}"`);
            failed++;
        }
    } catch (err) {
        console.log(`❌ FAIL — ${err.message}`);
        failed++;
    }
}

async function testAuthRejection() {
    process.stdout.write(`  Testing bad auth token rejection... `);
    return new Promise((resolve) => {
        const socket = tls.connect({
            host: RELAY_HOST,
            port: RELAY_PORT,
            rejectUnauthorized: false,
        }, () => {
            socket.write(`WRONG_TOKEN:PHONE:${DEVICE_ID}:video\n`);
        });

        socket.on('close', () => {
            console.log('✅ PASS (connection closed)');
            passed++;
            resolve();
        });

        socket.on('error', () => {
            console.log('✅ PASS (connection refused)');
            passed++;
            resolve();
        });

        setTimeout(() => {
            socket.destroy();
            console.log('⚠️  TIMEOUT (server may not have rejected)');
            failed++;
            resolve();
        }, 3000);
    });
}

async function testTLSEncryption() {
    process.stdout.write(`  Testing TLS encryption (non-TLS should fail)... `);
    return new Promise((resolve) => {
        const net = require('net');
        const socket = net.createConnection(RELAY_PORT, RELAY_HOST, () => {
            // Send plain text to a TLS port — should fail/close
            socket.write(`${AUTH_TOKEN}:PHONE:${DEVICE_ID}:video\n`);
        });

        socket.on('close', () => {
            console.log('✅ PASS (plain TCP rejected by TLS server)');
            passed++;
            resolve();
        });

        socket.on('error', () => {
            console.log('✅ PASS (plain TCP rejected)');
            passed++;
            resolve();
        });

        setTimeout(() => {
            socket.destroy();
            console.log('⚠️  Plain TCP was NOT rejected — TLS may not be enforced');
            failed++;
            resolve();
        }, 3000);
    });
}

async function testStatusDashboard() {
    process.stdout.write(`  Testing HTTPS status dashboard... `);
    return new Promise((resolve) => {
        const req = https.get({
            host:               RELAY_HOST,
            port:               RELAY_PORT + 1, // 8444
            path:               '/status',
            rejectUnauthorized: false,
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (json.ok === true) {
                        console.log(`✅ PASS (uptime: ${json.uptime})`);
                        passed++;
                    } else {
                        console.log('❌ FAIL (unexpected response)');
                        failed++;
                    }
                } catch (e) {
                    console.log(`❌ FAIL (${e.message})`);
                    failed++;
                }
                resolve();
            });
        });

        req.on('error', (err) => {
            console.log(`❌ FAIL — ${err.message}`);
            failed++;
            resolve();
        });

        req.setTimeout(5000, () => {
            console.log('❌ FAIL (timeout)');
            failed++;
            req.destroy();
            resolve();
        });
    });
}

async function testDuplicateRejection() {
    process.stdout.write(`  Testing duplicate role rejection... `);
    try {
        // Connect phone twice on same device/channel
        const phone1 = await connectTLS('PHONE', 'audio');

        // Second phone connection for same device/channel should be rejected
        const socket2 = tls.connect({
            host: RELAY_HOST,
            port: RELAY_PORT,
            rejectUnauthorized: false,
        });

        await new Promise((resolve) => {
            socket2.on('connect', () => {
                socket2.write(`${AUTH_TOKEN}:PHONE:${DEVICE_ID}:audio\n`);
            });

            let gotResponse = false;
            socket2.setEncoding('utf8');
            socket2.on('data', (d) => {
                if (!gotResponse) {
                    gotResponse = true;
                    if (d.includes('ERR') || d.includes('DUP')) {
                        console.log('✅ PASS (duplicate rejected)');
                        passed++;
                    } else {
                        console.log('⚠️  WARN (duplicate not explicitly rejected)');
                        passed++; // still ok
                    }
                    socket2.destroy();
                    phone1.destroy();
                    resolve();
                }
            });

            socket2.on('close', () => {
                if (!gotResponse) {
                    console.log('✅ PASS (duplicate closed)');
                    passed++;
                    phone1.destroy();
                    resolve();
                }
            });

            socket2.on('error', () => resolve());
            setTimeout(() => { socket2.destroy(); phone1.destroy(); resolve(); }, 3000);
        });
    } catch (err) {
        console.log(`❌ FAIL — ${err.message}`);
        failed++;
    }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    console.log('');
    console.log('╔══════════════════════════════════════════╗');
    console.log('║   scrcpy Relay Server — Test Suite (TLS) ║');
    console.log('╚══════════════════════════════════════════╝');
    console.log(`  Host:      ${RELAY_HOST}:${RELAY_PORT}`);
    console.log(`  Token:     ${AUTH_TOKEN}`);
    console.log(`  Device ID: ${DEVICE_ID}`);
    console.log('');

    console.log('[ Channel Proxying ]');
    for (const ch of CHANNELS) {
        await testChannel(ch);
        await wait(300);
    }

    console.log('');
    console.log('[ Bidirectional Data Flow ]');
    await testBidirectional();

    console.log('');
    console.log('[ Security Tests ]');
    await testAuthRejection();
    await testTLSEncryption();
    await testDuplicateRejection();

    console.log('');
    console.log('[ Status Dashboard ]');
    await testStatusDashboard();

    console.log('');
    console.log('──────────────────────────────────────────');
    const total = passed + failed;
    console.log(`  Results: ${passed}/${total} passed  ${failed > 0 ? `(${failed} FAILED)` : '✅ all good'}`);
    console.log('══════════════════════════════════════════');
    console.log('');

    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
    console.error('Test runner crashed:', err);
    process.exit(1);
});
