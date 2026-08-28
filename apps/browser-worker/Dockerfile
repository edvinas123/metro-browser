# Pin to a Playwright image whose bundled browsers match the playwright dep
# version resolved in package-lock.json. Keep this tag in lockstep with the
# `playwright` version in the lockfile — a mismatch means the launched browser
# revision is absent from /ms-playwright and every action fails at launch.
FROM mcr.microsoft.com/playwright:v1.62.1-noble

WORKDIR /app
ENV NODE_ENV=production

# Install workspace deps from the repo root context.
# Copy the lockfile and use `npm ci` for reproducible, lockfile-pinned installs.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/browser-worker/package.json apps/browser-worker/package.json
RUN npm ci --omit=dev

COPY packages/shared packages/shared
COPY apps/browser-worker apps/browser-worker

ENV HOST=0.0.0.0 PORT=4000
EXPOSE 4000

# tsx runs TS directly; a tsc build step can replace this once bundling is decided.
RUN npm install -g tsx@4.16.0
CMD ["tsx", "apps/browser-worker/src/server.ts"]
