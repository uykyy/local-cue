#!/data/data/com.termux/files/usr/bin/sh
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
IP="${1:-}"
if [ -z "$IP" ]; then
  IP=$(node -e "const os=require('os'),n=os.networkInterfaces();for(const k of Object.keys(n)){if(/wlan|wifi/i.test(k)){for(const i of n[k]||[]){if((i.family==='IPv4'||i.family===4)&&!i.internal){console.log(i.address);process.exit(0);}}}}for(const k of Object.keys(n)){for(const i of n[k]||[]){if((i.family==='IPv4'||i.family===4)&&!i.internal){console.log(i.address);process.exit(0);}}}")
fi

if [ -z "$IP" ]; then
  echo "[ERROR] IP Wi-Fi tidak terdeteksi. Jalankan manual: ./gen-cert.sh 192.168.x.x"
  exit 1
fi

mkdir -p "$DIR/certs"
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$DIR/certs/key.pem" \
  -out "$DIR/certs/cert.pem" \
  -days 365 \
  -subj "/CN=$IP" \
  -addext "subjectAltName=IP:$IP,IP:127.0.0.1"

echo "[OK] Sertifikat HTTPS dibuat untuk IP: $IP"
