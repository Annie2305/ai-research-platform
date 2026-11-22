# Platform API, agent-worker, job-worker and migrate image (component-architecture §1). Build from the repository root:
#   docker build -f apps/api/Dockerfile .
# Company CI (ticket 44) passes its internal base image and npm mirror; the defaults are the public ones:
#   docker build -f apps/api/Dockerfile --build-arg BASE_IMAGE=<registry>/node:22.22.0-bookworm-slim \
#     --build-arg NPM_REGISTRY=https://<npm-mirror>/ .
# No `# syntax=` line: that would pull a frontend image from Docker Hub; the builder's built-in frontend is enough.
# Runs TypeScript with tsx, like the mock API. Installs the api workspace and its workspace dependencies
# (@arp/shared-types, @arp/agent-runtime). Default command: the API; the agent-worker runs src/agent-worker/main.ts.
ARG BASE_IMAGE=node:22.22.0-bookworm-slim
FROM ${BASE_IMAGE}
ARG NPM_REGISTRY=https://registry.npmjs.org/

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY packages/shared-types/package.json packages/shared-types/
COPY packages/agent-runtime/package.json packages/agent-runtime/
# `npm ci` installs exactly the committed lockfile; npm rewrites its registry.npmjs.org URLs to NPM_REGISTRY.
RUN npm_config_registry="$NPM_REGISTRY" npm_config_update_notifier=false npm ci --workspace @arp/api --omit=dev --no-audit --no-fund \
  && npm cache clean --force

COPY tsconfig.base.json ./
COPY packages/shared-types/tsconfig.json packages/shared-types/
COPY packages/shared-types/src packages/shared-types/src
COPY packages/agent-runtime/tsconfig.json packages/agent-runtime/
COPY packages/agent-runtime/src packages/agent-runtime/src
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
COPY apps/api/migrations apps/api/migrations
# Built-in Domain Bundles (ticket 34): data the job-worker seeds into the Library.
COPY apps/api/domain-bundles apps/api/domain-bundles

WORKDIR /app/apps/api
# The image's `node` user, by number so Kubernetes `runAsNonRoot` can verify it.
USER 1000:1000
# 8080: API; 8081: content origin (ADR-017), a second listener of the same process.
EXPOSE 8080 8081
CMD ["/app/node_modules/.bin/tsx", "src/main.ts"]
