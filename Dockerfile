FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY . .

# User accounts and tenant directories (or single-tenant config/store) are written here,
# so this path must be a mounted volume or a deploy wipes the settings.
ENV DATA_DIR=/data

EXPOSE 8787
CMD ["node", "server/server.js"]
