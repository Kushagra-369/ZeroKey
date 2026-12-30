FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv && rm -rf /var/lib/apt/lists/*

WORKDIR /app/Backend
COPY Backend/package*.json ./
RUN npm ci

COPY Backend/ ./
RUN npm run build

COPY BiometricService/ /app/BiometricService

RUN python3 -m venv /opt/biometric-venv && \
    /opt/biometric-venv/bin/pip install --no-cache-dir \
    -r /app/BiometricService/requirements.txt

COPY start-render.sh /app/start-render.sh
RUN chmod +x /app/start-render.sh

ENV BIOMETRIC_SERVICE_URL=http://127.0.0.1:8002

CMD ["/app/start-render.sh"]
