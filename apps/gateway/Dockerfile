# --- UI build stage: compile the React dashboard to static assets ---
FROM node:20-bookworm-slim AS ui
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/dashboard/package.json apps/dashboard/package.json
RUN npm ci
COPY packages/shared packages/shared
COPY apps/dashboard apps/dashboard
RUN npm run build:ui

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/gateway/package.json apps/gateway/package.json
RUN npm ci --omit=dev --ignore-scripts

COPY packages/shared packages/shared
COPY apps/gateway apps/gateway

# Bring in the pre-built dashboard so the gateway can serve it at /ui.
COPY --from=ui /app/apps/dashboard/dist apps/dashboard/dist

ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
RUN npm install -g tsx@4.16.0
CMD ["tsx", "apps/gateway/src/server.ts"]

# Deploy packaging is provisional pending the the target PaaS deploy contract.
