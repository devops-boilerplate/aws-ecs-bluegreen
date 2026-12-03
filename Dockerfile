# syntax=docker/dockerfile:1

# ---- Build stage ----
FROM node:24-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- Production dependencies ----
FROM node:24-alpine AS deps

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

# ---- RDS CA bundle ----
FROM node:24-alpine AS certs
RUN wget -qO /global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem

# ---- Runtime stage ----
FROM node:24-alpine AS runtime

ARG APP_VERSION=dev

# The floating node:24-alpine tag can lag behind Alpine security patches.
RUN apk upgrade --no-cache

LABEL org.opencontainers.image.title="aws-ecs-bluegreen" \
      org.opencontainers.image.description="Stateful Node.js API on AWS ECS Fargate" \
      org.opencontainers.image.source="https://github.com/devops-boilerplate/aws-ecs-bluegreen" \
      org.opencontainers.image.version="${APP_VERSION}"

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

RUN rm -rf \
      /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack \
      /usr/local/lib/node_modules/yarn \
      /opt/yarn-v1.22.22 \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/corepack \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY --from=certs /global-bundle.pem ./certs/global-bundle.pem
COPY package*.json ./

USER appuser

ENV NODE_ENV=production \
    PORT=8080 \
    APP_VERSION=${APP_VERSION}

EXPOSE 8080

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["wget", "--no-verbose", "--tries=1", "--spider", "http://127.0.0.1:8080/health"]

CMD ["node", "dist/server.js"]
