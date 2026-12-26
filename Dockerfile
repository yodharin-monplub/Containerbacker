# Multi-stage build on Debian slim (glibc-compatible with better-sqlite3 prebuilt binaries)
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json tsconfig.web.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

# Create persistent data & disk-backed staging directories
RUN mkdir -p /app/data /app/data/tmp

EXPOSE 3080
CMD ["node", "dist/server/index.js"]
