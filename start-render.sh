#!/bin/sh
set -eu

if [ -z "${BIOMETRIC_SERVICE_KEY:-}" ]; then
  echo "ERROR: BIOMETRIC_SERVICE_KEY is missing"
  exit 1
fi

/opt/biometric-venv/bin/uvicorn main:app \
  --app-dir /app/BiometricService \
  --host 127.0.0.1 \
  --port 8002 &

cd /app/Backend
exec node dist/server.js
