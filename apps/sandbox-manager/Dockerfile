# Sandbox Manager image (ticket 26, ADR-016, RA-01 C1). Build from the repository root:
#   docker build -f apps/sandbox-manager/Dockerfile .
# Company CI passes its internal base image and npm mirror; the defaults are the public ones (as for apps/api).
# Only this workspace is installed: the image has no database, object-store, queue or model client code.
ARG BASE_IMAGE=node:22.22.0-bookworm-slim
FROM ${BASE_IMAGE}
ARG NPM_REGISTRY=https://registry.npmjs.org/

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json .npmrc ./
COPY apps/sandbox-manager/package.json apps/sandbox-manager/
RUN npm_config_registry="$NPM_REGISTRY" npm_config_update_notifier=false npm ci --workspace @arp/sandbox-manager --omit=dev --no-audit --no-fund \
  && npm cache clean --force

COPY tsconfig.base.json ./
COPY apps/sandbox-manager/tsconfig.json apps/sandbox-manager/
COPY apps/sandbox-manager/src apps/sandbox-manager/src

WORKDIR /app/apps/sandbox-manager
# Root, with every capability dropped by Compose (cap_drop: ALL, no-new-privileges, read-only root): the runtime
# socket is root-owned, and RA-01 accepts that holding it is host-root-equivalent. It writes only to /staging.
USER 0:0
EXPOSE 8080
CMD ["/app/node_modules/.bin/tsx", "src/main.ts"]
