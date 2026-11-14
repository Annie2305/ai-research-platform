# syntax=docker/dockerfile:1
# Platform API and agent-worker image (component-architecture §1). Build from the repository root:
#   docker build -f apps/api/Dockerfile .
# Runs TypeScript with tsx, like the mock API. Installs the api workspace and its workspace dependencies
# (@arp/shared-types, @arp/agent-runtime). Default command: the API; the agent-worker runs src/agent-worker/main.ts.
FROM node:22.22.0-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY packages/shared-types/package.json packages/shared-types/
COPY packages/agent-runtime/package.json packages/agent-runtime/
RUN npm ci --workspace @arp/api --omit=dev && npm cache clean --force

COPY tsconfig.base.json ./
COPY packages/shared-types/tsconfig.json packages/shared-types/
COPY packages/shared-types/src packages/shared-types/src
COPY packages/agent-runtime/tsconfig.json packages/agent-runtime/
COPY packages/agent-runtime/src packages/agent-runtime/src
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
COPY apps/api/migrations apps/api/migrations

WORKDIR /app/apps/api
USER node
EXPOSE 8080
CMD ["/app/node_modules/.bin/tsx", "src/main.ts"]
