#!/data/data/com.termux/files/usr/bin/sh
set -u

pkill -x node 2>/dev/null || true
sleep 1

cleanup() {
  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock >/dev/null 2>&1 || true
  fi
  exit 0
}
trap cleanup INT TERM EXIT

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock >/dev/null 2>&1 || true
  echo "[OK] Wake-lock aktif — layar HP boleh dikunci saat live."
else
  echo "[INFO] termux-wake-lock tidak ditemukan, lewati wake-lock."
fi

node "$HOME/local-cue/server.js"
