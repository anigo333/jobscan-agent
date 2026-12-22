FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production HOME=/opt/jobscan-runtime JOBSCAN_HOME=/data PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN groupadd --system --gid 10001 jobscan && useradd --system --uid 10001 --gid jobscan --home /data jobscan \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
       python3 python3-venv ca-certificates \
       libgtk-3-0 \
       fonts-liberation fonts-noto-color-emoji fonts-noto-core \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=jobscan:jobscan /app/package.json /app/package-lock.json ./
COPY --from=build --chown=jobscan:jobscan /app/node_modules ./node_modules
COPY --from=build --chown=jobscan:jobscan /app/dist ./dist
COPY --chown=jobscan:jobscan src/browser/workers/camoufox_worker.py ./src/browser/workers/camoufox_worker.py
COPY --chown=jobscan:jobscan fixtures/standalone ./fixtures/standalone
COPY --chown=jobscan:jobscan deploy/container-entrypoint.sh /usr/local/bin/jobscan-entrypoint
RUN chmod 0555 /usr/local/bin/jobscan-entrypoint \
  && mkdir /data /ms-playwright /opt/jobscan-runtime \
  && chown jobscan:jobscan /data /ms-playwright /opt/jobscan-runtime \
  && npx playwright install --with-deps chromium \
  && chown -R jobscan:jobscan /ms-playwright
USER jobscan
RUN node /app/dist/cli.js --home /opt/jobscan-runtime browser install camofox
FROM runtime AS release
EXPOSE 3210
ENTRYPOINT ["jobscan-entrypoint"]
CMD ["start", "--host", "0.0.0.0", "--port", "3210", "--allow-public-bind"]
