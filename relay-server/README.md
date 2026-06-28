# scrcpy Relay Server

Bridges your Android device and PC over the internet.
Proxies 3 channels: **video**, **audio**, **control**.

---

## Quick Start

### 1. Copy to your Oracle VPS
```bash
scp -r relay-server/ ubuntu@YOUR_VPS_IP:~/scrcpy-relay/
ssh ubuntu@YOUR_VPS_IP
cd ~/scrcpy-relay
```

### 2. Deploy
```bash
bash deploy.sh your-secret-token
```

### 3. Test
```bash
# On your PC (run relay server locally first for testing)
node server.js &
node test-relay.js 127.0.0.1 8080 changeme-secret-token

# Test against your VPS
node test-relay.js YOUR_VPS_IP 8080 your-secret-token
```

### 4. Check Status
```
http://YOUR_VPS_IP:8083/status
```

---

## Handshake Protocol

Every connecting socket sends ONE line before raw streaming begins:

```
TOKEN:ROLE:DEVICE_ID:CHANNEL\n
```

| Field | Values | Example |
|-------|--------|---------|
| TOKEN | your secret | `mytoken123` |
| ROLE | `PHONE` or `PC` | `PHONE` |
| DEVICE_ID | alphanumeric/dash/underscore | `my-phone-01` |
| CHANNEL | `video`, `audio`, or `control` | `video` |

Server responds with `OK\n` then switches to raw byte proxying.

---

## Ports

| Port | Purpose |
|------|---------|
| 8080 | Main relay (all 3 channels multiplexed) |
| 8083 | HTTP status endpoint |

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `RELAY_AUTH_TOKEN` | `changeme-secret-token` | Shared secret |

**Change the token before deploying!**

---

## Next Steps

After relay server is working:
1. Modify `DesktopConnection.java` on Android side
2. Modify `server.c` on PC client side  
3. Build Android app wrapper
