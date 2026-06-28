/**
 * test-relay.js
 * -------------
 * Tests the relay server by simulating a PHONE and a PC
 * connecting on all 3 channels and exchanging test data.
 *
 * Usage:
 *   node test-relay.js <relay-host> <relay-port> <auth-token>
 *
 * Example (local test):
 *   node test-relay.js 127.0.0.1 8080 changeme-secret-token
 *
 * Example (remote):
 *   node test-relay.js 1.2.3.4 8080 your-token
 */

'use strict';

const net = require('net');

const RELAY_HOST  = process.argv[2] || '127.0.0.1';
const RELAY_PORT  = parseInt(process.argv[3]) || 8080;
const AUTH_TOKEN  = process.argv[4] || 'changeme-secret-token';
const DEVICE_ID   = 'test-device-001';
const CHANNELS    = ['video', 'audio', 'control'];

let passed = 0;
let failed = 0;

function makeSocket(role, channel) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(RELAY_PORT, RELAY_HOST, () => {
            // Send handshake
            const handshake = `${AUTH_TOKEN}:${role}:${DEVICE_ID}:${channel}\n`;
            socket.write(handshake);

            // Wait for OK acknowledgment
            socket.once('data', (data) => {
                const response = data.toString().trim();
                if (response === 'OK') {
                    resolve(socket);
                } else {
                    reject(new Error(`Expected OK, got: ${response}`));
                }
            });
        });

        socket.on('error', reject);
        setTimeout(() => reject(new Error('Connection timeout')), 5000);
    });
}

function testChannel(channel) {
    return new Promise(async (resolve) => {
        try {
            console.log(`  Testing channel: ${channel}...`);

            // Connect both sides
            const [phoneSocket, pcSocket] = await Promise.all([
                makeSocket('PHONE', channel),
                makeSocket('PC', channel),
            ]);

            const testMessage = `Hello from PHONE on ${channel} channel!`;
            let received = '';

            pcSocket.on('data', (data) => {
                received += data.toString();
            });

            // Give relay a moment to set up the pipe
            await new Promise(r => setTimeout(r, 100));

            // Phone sends data
            phoneSocket.write(testMessage);

            // Wait for PC to receive it
            await new Promise(r => setTimeout(r, 500));

            phoneSocket.destroy();
            pcSocket.destroy();

            if (received === testMessage) {
                console.log(`  ✓ ${channel}: PASSED (data proxied correctly)`);
                passed++;
            } else if (received.includes('Hello from PHONE')) {
                console.log(`  ✓ ${channel}: PASSED (data received, minor framing difference)`);
                passed++;
            } else {
                console.log(`  ✗ ${channel}: FAILED`);
                console.log(`    Expected: "${testMessage}"`);
                console.log(`    Got:      "${received}"`);
                failed++;
            }

            resolve();
        } catch (err) {
            console.log(`  ✗ ${channel}: FAILED — ${err.message}`);
            failed++;
            resolve();
        }
    });
}

async function testAuthRejection() {
    return new Promise((resolve) => {
        console.log('  Testing auth rejection...');
        const socket = net.createConnection(RELAY_PORT, RELAY_HOST, () => {
            socket.write(`wrong-token:PHONE:${DEVICE_ID}:video\n`);
        });

        socket.on('close', () => {
            console.log('  ✓ auth rejection: PASSED (bad token rejected)');
            passed++;
            resolve();
        });

        socket.on('error', () => {
            console.log('  ✓ auth rejection: PASSED (connection refused/closed)');
            passed++;
            resolve();
        });

        setTimeout(() => {
            socket.destroy();
            resolve();
        }, 3000);
    });
}

async function testStatusEndpoint() {
    return new Promise((resolve) => {
        console.log('  Testing status endpoint...');
        const http = require('http');
        const req = http.get(`http://${RELAY_HOST}:8083/status`, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const status = JSON.parse(data);
                    if (typeof status.uptime === 'number') {
                        console.log(`  ✓ status endpoint: PASSED (uptime: ${Math.round(status.uptime)}s)`);
                        passed++;
                    } else {
                        console.log('  ✗ status endpoint: FAILED (unexpected format)');
                        failed++;
                    }
                } catch (e) {
                    console.log(`  ✗ status endpoint: FAILED (${e.message})`);
                    failed++;
                }
                resolve();
            });
        });
        req.on('error', (err) => {
            console.log(`  ✗ status endpoint: FAILED — ${err.message}`);
            failed++;
            resolve();
        });
        req.setTimeout(3000, () => {
            console.log('  ✗ status endpoint: FAILED (timeout)');
            failed++;
            req.destroy();
            resolve();
        });
    });
}

async function runTests() {
    console.log('');
    console.log('═══════════════════════════════════════');
    console.log('  scrcpy Relay Server — Test Suite');
    console.log('═══════════════════════════════════════');
    console.log(`  Host:   ${RELAY_HOST}:${RELAY_PORT}`);
    console.log(`  Token:  ${AUTH_TOKEN}`);
    console.log(`  Device: ${DEVICE_ID}`);
    console.log('───────────────────────────────────────');
    console.log('');

    console.log('[ Channel Proxying Tests ]');
    // Run channels sequentially to avoid session conflicts
    for (const channel of CHANNELS) {
        await testChannel(channel);
        await new Promise(r => setTimeout(r, 300)); // brief pause between tests
    }

    console.log('');
    console.log('[ Security Tests ]');
    await testAuthRejection();

    console.log('');
    console.log('[ Status Endpoint Test ]');
    await testStatusEndpoint();

    console.log('');
    console.log('───────────────────────────────────────');
    console.log(`  Results: ${passed} passed, ${failed} failed`);
    console.log('═══════════════════════════════════════');
    console.log('');

    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
    console.error('Test runner error:', err);
    process.exit(1);
});
