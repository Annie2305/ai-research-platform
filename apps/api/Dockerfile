# syntax=docker/dockerfile:1
# Platform API image (component-architecture §1). Build from the repository root:
#   docker build -f apps/api/Dockerfile .
# Runs TypeScript with tsx, like the mock API. Only the api workspace and @arp/shared-types are installed.
FROM node:22.22.0-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY packages/shared-types/package.json packages/shared-types/
# engine-strict is relaxed only because the lockfile also covers other workspaces (agent-runtime needs Node >= 22.19,
# which this image has anyway); nothing outside @arp/api is installed.
RUN npm ci --workspace @arp/api --omit=dev --engine-strict=false && npm cache clean --force

COPY tsconfig.base.json ./
COPY packages/shared-types/tsconfig.json packages/shared-types/
COPY packages/shared-types/src packages/shared-types/src
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
COPY apps/api/migrations apps/api/migrations

WORKDIR /app/apps/api
USER node
EXPOSE 8080
CMD ["/app/node_modules/.bin/tsx", "src/main.ts"]
