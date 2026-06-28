#!/bin/bash
# deploy.sh — Run this ON your Oracle VPS after copying files
# Usage: bash deploy.sh <your-secret-token>

set -e

TOKEN=${1:-"changeme-secret-token"}

echo "================================================"
echo "  scrcpy Relay Server — Deployment Script"
echo "================================================"

# Set the auth token as environment variable in PM2
export RELAY_AUTH_TOKEN="$TOKEN"

# Start (or restart) with PM2
pm2 delete scrcpy-relay 2>/dev/null || true
pm2 start server.js \
    --name scrcpy-relay \
    --env production \
    -- --no-watch

# Set environment variable properly for PM2
pm2 set pm2:RELAY_AUTH_TOKEN "$TOKEN" 2>/dev/null || true

# Save PM2 config so it survives reboots
pm2 save

# Enable PM2 to start on system boot
pm2 startup | tail -1 | bash 2>/dev/null || true

echo ""
echo "✓ Relay server deployed!"
echo ""
echo "Commands:"
echo "  pm2 logs scrcpy-relay      — view logs"
echo "  pm2 status                 — check status"
echo "  pm2 restart scrcpy-relay   — restart"
echo "  pm2 stop scrcpy-relay      — stop"
echo ""
echo "Test it:"
echo "  node test-relay.js $(curl -s ifconfig.me) 8080 $TOKEN"
echo ""
