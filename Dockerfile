FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY . .

# User accounts and tenant directories (or single-tenant config/store) are written here,
# so this path must be a mounted volume or a deploy wipes the settings.
ENV DATA_DIR=/data

RUN addgroup -S app && adduser -S app -G app \
 && mkdir -p /data && chown app:app /data

USER app

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:8787/healthz || exit 1

CMD ["node", "server/server.js"]
