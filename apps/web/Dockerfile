# Web app image (ticket 44): Next.js `output: "standalone"`, a self-contained server.js. Build from the repository root:
#   docker build -f apps/web/Dockerfile .
# Company CI passes its internal base image and npm mirror; the defaults are the public ones:
#   docker build -f apps/web/Dockerfile --build-arg BASE_IMAGE=<registry>/node:22.22.0-bookworm-slim \
#     --build-arg NPM_REGISTRY=https://<npm-mirror>/ .
# The only network use is `npm ci` (AP-06): no `next/font/google`, telemetry off, nothing fetched by `next build`.
# The image is the same for every environment: the API and content origin are runtime variables (see
# docs/architecture/deployment.md), read per request by app/api/[...path]/route.ts and proxy.ts.
ARG BASE_IMAGE=node:22.22.0-bookworm-slim

FROM ${BASE_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmjs.org/
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    npm_config_update_notifier=false

COPY package.json package-lock.json .npmrc ./
COPY apps/web/package.json apps/web/
COPY packages/shared-types/package.json packages/shared-types/
# `npm ci` installs exactly the committed lockfile (dev dependencies too: the build needs TypeScript and Tailwind);
# npm rewrites its registry.npmjs.org URLs to NPM_REGISTRY.
RUN npm_config_registry="$NPM_REGISTRY" npm ci --workspace @arp/web --include-workspace-root --no-audit --no-fund

COPY tsconfig.base.json ./
COPY packages/shared-types/tsconfig.json packages/shared-types/
COPY packages/shared-types/src packages/shared-types/src
COPY apps/web apps/web
RUN npm run build -w @arp/web

FROM ${BASE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
# Traced server files only (no npm install here); owned by root, so the app can't modify its own code.
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
# The image's `node` user, by number so Kubernetes `runAsNonRoot` can verify it.
USER 1000:1000
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
