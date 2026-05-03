# ── Stage 1: install dependencies ────────────────────────────────────────────
FROM node:20-alpine AS builder

# install root deps (used by shared/ libraries — kafkajs, uuid)
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production

# install service-specific deps
WORKDIR /app/services/search_api
COPY services/search_api/package*.json ./
RUN npm ci --only=production

# ── Stage 2: runtime image ────────────────────────────────────────────────────
FROM node:20-alpine AS runtime

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app/services/search_api

COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/services/search_api/node_modules ./node_modules

# copy shared kafka library at project root so relative paths match local layout
COPY shared/ /app/shared/

# copy application code + frontend
COPY services/search_api/src/ ./src/
COPY services/search_api/public/ ./public/
COPY services/search_api/package*.json ./

USER appuser

EXPOSE 8000

CMD ["node", "src/index.js"]