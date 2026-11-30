#!/bin/bash
# ================================================================
#  AWS EC2 - DEPLOYMENT SCRIPT
#  File: /home/ubuntu/deploy.sh
#  Run: chmod +x deploy.sh && ./deploy.sh
# ================================================================

set -e  # किसी error वर script बंद होईल

echo "🚀 Petroleum IoT - EC2 Deployment सुरू..."

PROJECT_DIR="${PROJECT_DIR:-/home/ubuntu/petroleum-iot}"
BACKEND_DIR="${BACKEND_DIR:-$PROJECT_DIR/backend}"
if [[ ! -f "$BACKEND_DIR/server.js" ]]; then BACKEND_DIR="$(cd "$(dirname "$0")" && pwd)"; fi
FRONTEND_DIR="${FRONTEND_DIR:-$PROJECT_DIR/frontend}"
if [[ ! -f "$FRONTEND_DIR/vite.config.js" ]]; then FRONTEND_DIR="$(dirname "$BACKEND_DIR")/Pump_IOT_Frontend"; fi

# ── Step 1: Node.js & npm version check ──────────────────────────
echo "📦 Node version: $(node -v)"
echo "📦 npm version: $(npm -v)"

# ── Step 2: Backend Setup ─────────────────────────────────────────
echo ""
echo "⚙️  Backend setup..."
cd "$BACKEND_DIR"
npm ci --omit=dev

# .env.production → .env copy करा
install -m 600 .env.production .env

# PM2 ने backend start/restart करा
if pm2 list | grep -q "petroleum-backend"; then
    NODE_ENV=production pm2 restart petroleum-backend --update-env
else
    NODE_ENV=production pm2 start server.js --name petroleum-backend
fi
health_url="${HEALTH_URL:-http://127.0.0.1:5000/api/health}"
for attempt in {1..30}; do
    if curl -fsS --max-time 3 "$health_url" >/dev/null; then break; fi
    if [ "$attempt" -eq 30 ]; then echo "Backend database or broker is unavailable" >&2; exit 1; fi
    sleep 2
done

# ── Step 3: Frontend Build ────────────────────────────────────────
echo ""
echo "🏗️  Frontend build..."
cd "$FRONTEND_DIR"
npm ci
npm run build  # हे .env.production automatically वापरतो

# Create symlink so Nginx /p2t/ subpath directly resolves all static assets
ln -sfn . "$FRONTEND_DIR/dist/p2t"

echo "✅ Frontend build complete → dist/ folder ready"

# ── Step 4: Nginx reload ──────────────────────────────────────────
sudo systemctl reload nginx
echo "✅ Nginx reloaded"

# ── Step 5: PM2 save ─────────────────────────────────────────────
pm2 save
echo "✅ PM2 startup config saved"

IMDS_TOKEN=$(curl -s --max-time 2 -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600" || true)
if [[ -n "$IMDS_TOKEN" ]]; then
    PUBLIC_IP=$(curl -s --max-time 2 -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4 || echo "localhost")
else
    PUBLIC_IP=$(curl -s --max-time 2 http://169.254.169.254/latest/meta-data/public-ipv4 || echo "localhost")
fi

echo ""
echo "🎉 Deployment Complete!"
echo "   Frontend: http://$PUBLIC_IP/p2t/"
echo "   Backend API: http://$PUBLIC_IP/p2t-backend/api/v1"
