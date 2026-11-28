#!/usr/bin/env bash
# نشر الموقع على Ubuntu/Debian VM (Google Compute Engine) — شغّله من مجلد المشروع:
#   bash deploy.sh yourdomain.com        (مع دومين + HTTPS تلقائي)
#   bash deploy.sh                       (من غير دومين: على المنفذ 8080 مباشرة)
set -e
DOMAIN="$1"

if [ ! -f .env ]; then
  read -rp "اسم المطوّر (ADMIN_USERNAME) [dev]: " U; U=${U:-dev}
  read -rsp "كلمة سر المطوّر (8+ خانات): " P; echo
  printf 'ADMIN_USERNAME=%s\nADMIN_PASSWORD=%s\nPORT=8080\n' "$U" "$P" > .env
  chmod 600 .env
fi
# الكوكي Secure بيشتغل بس على HTTPS، فنفعّله بس لما يبقى في دومين
sed -i '/^NODE_ENV=/d' .env
[ -n "$DOMAIN" ] && echo "NODE_ENV=production" >> .env

if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
npm install --omit=dev --no-audit --no-fund
command -v pm2 >/dev/null || sudo npm i -g pm2

pm2 delete wa-hunter 2>/dev/null || true
pm2 start server.js --name wa-hunter
pm2 save
sudo env PATH=$PATH pm2 startup systemd -u "$USER" --hp "$HOME" >/dev/null || true

if [ -n "$DOMAIN" ]; then
  if ! command -v caddy >/dev/null; then
    sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
    sudo apt-get update && sudo apt-get install -y caddy
  fi
  printf '%s {\n  reverse_proxy localhost:%s\n}\n' "$DOMAIN" 8080 | sudo tee /etc/caddy/Caddyfile >/dev/null
  sudo systemctl restart caddy
  echo "✅ جاهز: https://$DOMAIN (تأكد إن الدومين موجّه لـ IP السيرفر)"
else
  echo "✅ جاهز: http://IP-السيرفر:8080  (افتح المنفذ في Firewall بتاع جوجل)"
fi
