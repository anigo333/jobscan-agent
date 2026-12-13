FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production JOBSCAN_HOME=/data
RUN groupadd --system --gid 10001 jobscan && useradd --system --uid 10001 --gid jobscan --home /data jobscan
WORKDIR /app
COPY --from=build --chown=jobscan:jobscan /app/package.json /app/package-lock.json ./
COPY --from=build --chown=jobscan:jobscan /app/node_modules ./node_modules
COPY --from=build --chown=jobscan:jobscan /app/dist ./dist
COPY --chown=jobscan:jobscan deploy/container-entrypoint.sh /usr/local/bin/jobscan-entrypoint
RUN chmod 0555 /usr/local/bin/jobscan-entrypoint && mkdir /data && chown jobscan:jobscan /data
USER jobscan
EXPOSE 3210
ENTRYPOINT ["jobscan-entrypoint"]
CMD ["start", "--host", "0.0.0.0", "--port", "3210", "--allow-public-bind"]
