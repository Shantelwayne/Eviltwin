# scrcpy Relay Server — TLS/HTTPS

Bridges your Android device and PC over the internet using **TLS encryption**.

## Architecture

```
[Android Phone]  ──TLS──►  [Relay Server]  ◄──TLS──  [PC - scrcpy client]
                            (Oracle VPS)
                            port 8443 = streams (video/audio/control)
                            port 8444 = HTTPS status dashboard
```

## Ports

| Port | Protocol | Purpose |
|------|----------|---------|
| 8443 | TLS      | scrcpy stream relay (video + audio + control) |
| 8444 | HTTPS    | Status dashboard (browser accessible) |

## Quick Start (Oracle Free Tier VPS)

### 1. Install Node.js on your VPS

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2. Upload and install

```bash
# Clone your repo on the VPS
git clone https://github.com/Shantelwayne/Eviltwin.git
cd Eviltwin/relay-server

# No npm install needed — uses only Node.js built-ins
```

### 3. Set environment variables

```bash
export RELAY_AUTH_TOKEN="your-strong-secret-here"
export RELAY_PORT=8443
export STATUS_PORT=8444
```

### 4. Start the server

```bash
# Development (self-signed cert auto-generated)
node server.js

# Production with Let's Encrypt certs
TLS_CERT=/etc/letsencrypt/live/yourdomain.com/fullchain.pem \
TLS_KEY=/etc/letsencrypt/live/yourdomain.com/privkey.pem \
node server.js
```

### 5. Open firewall ports (Oracle Cloud)

In Oracle Cloud Console → Virtual Cloud Network → Security Lists:
- Add ingress rule: TCP port **8443**
- Add ingress rule: TCP port **8444**

Also on the VPS:
```bash
sudo iptables -I INPUT -p tcp --dport 8443 -j ACCEPT
sudo iptables -I INPUT -p tcp --dport 8444 -j ACCEPT
```

## TLS Certificates

### Development (auto self-signed)
The server generates a self-signed cert automatically in `./certs/`.
Clients must trust it (or disable cert verification for testing).

### Production (Let's Encrypt — free)
```bash
sudo apt install certbot
sudo certbot certonly --standalone -d yourdomain.com

# Then start server with:
TLS_CERT=/etc/letsencrypt/live/yourdomain.com/fullchain.pem \
TLS_KEY=/etc/letsencrypt/live/yourdomain.com/privkey.pem \
node server.js
```

## Status Dashboard

Open in browser:
```
https://YOUR_VPS_IP:8444
```

Shows live session status, active channels, bytes relayed.

> Note: With self-signed certs, browser will show a warning — click "Advanced → Proceed" for testing.

## Connection Protocol

Clients send a single handshake line after TLS handshake:
```
TOKEN:ROLE:DEVICE_ID:CHANNEL\n
```

- `TOKEN`     = value of `RELAY_AUTH_TOKEN`
- `ROLE`      = `PHONE` or `PC`
- `DEVICE_ID` = unique device identifier (alphanumeric, max 64 chars)
- `CHANNEL`   = `video`, `audio`, or `control`

Server responds `OK\n` on success, `ERR:AUTH\n` / `ERR:FULL\n` on failure.

## Run as Service (systemd)

```ini
# /etc/systemd/system/scrcpy-relay.service
[Unit]
Description=scrcpy Relay Server
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/Eviltwin/relay-server
Environment=RELAY_AUTH_TOKEN=your-secret-here
Environment=RELAY_PORT=8443
Environment=STATUS_PORT=8444
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable scrcpy-relay
sudo systemctl start scrcpy-relay
sudo systemctl status scrcpy-relay
```
