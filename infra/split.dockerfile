# syntax=docker/dockerfile:1-labs
FROM debian:12-slim AS base-builder

# Install base dependencies including tini for better caching
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    curl \
    bash \
    tar \
    xz-utils \
    libatomic1 \
    ca-certificates \
    tini \
    wget \
    git \
    && rm -rf /var/lib/apt/lists/* \
    && /usr/bin/tini --version

# Install asdf version manager
ENV ASDF_VERSION=v0.18.0
ENV ASDF_DIR=/root/.asdf
ENV ASDF_DATA_DIR=${ASDF_DIR}
ENV PATH="${ASDF_DIR}:${ASDF_DATA_DIR}/shims:$PATH"

RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ]; then ARCH="arm64"; fi && \
    if [ "$ARCH" = "x86_64" ]; then ARCH="amd64"; fi && \
    wget -q https://github.com/asdf-vm/asdf/releases/download/${ASDF_VERSION}/asdf-${ASDF_VERSION}-linux-${ARCH}.tar.gz -O /tmp/asdf.tar.gz && \
    mkdir -p $ASDF_DIR && \
    tar -xzf /tmp/asdf.tar.gz -C $ASDF_DIR && \
    rm /tmp/asdf.tar.gz

# Keeps remote turbo artifacts (e.g. native sharp binaries in Next.js
# standalone output) from being shared across architectures or with CI.
ARG TARGETPLATFORM
ENV CACHE_PLATFORM=docker-${TARGETPLATFORM}

# Create app directory
WORKDIR /app

COPY .tool-versions ./
COPY infra/install-tools.sh /tmp/install-tools.sh

RUN bash /tmp/install-tools.sh && rm /tmp/install-tools.sh

# verify that pnpm store path
RUN STORE_PATH="/root/.local/share/pnpm/store" && \
    if [ "${STORE_PATH#/root/.local/share/pnpm/store}" = "${STORE_PATH}" ]; then \
        echo "pnpm store path mismatch: ${STORE_PATH}"; \
        exit 1; \
    fi && \
    echo "pnpm store path matches: ${STORE_PATH}"

# Builder for API
FROM base-builder AS api-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=api... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=api

# Builder for Gateway
FROM base-builder AS gateway-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=gateway... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=gateway

# Builder for UI
FROM base-builder AS ui-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=ui... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=ui

# Builder for Playground
FROM base-builder AS playground-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=playground... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=playground

# Builder for Worker
FROM base-builder AS worker-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=worker... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=worker

# Builder for Docs
FROM base-builder AS docs-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=docs... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=docs

# Builder for Admin
FROM base-builder AS admin-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=admin... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=admin

# Builder for Code
FROM base-builder AS code-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=code... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=code

# Builder for Airside
FROM base-builder AS airside-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/**/package.json .
COPY patches/ ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=airside... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN --mount=type=secret,id=TURBO_TEAM,env=TURBO_TEAM pnpm run build --filter=airside

FROM debian:12-slim AS runtime

# Install base runtime dependencies
RUN apt-get update && apt-get install -y --no-install-recommends bash libatomic1 && rm -rf /var/lib/apt/lists/*

# copy asdf, nodejs, pnpm, and tini from base-builder stage
COPY --from=base-builder /root/.asdf /root/.asdf
COPY --from=base-builder /usr/bin/tini /tini
COPY --from=base-builder /app/.tool-versions ./.tool-versions
ENV ASDF_DIR=/root/.asdf
ENV ASDF_DATA_DIR=${ASDF_DIR}

# Set working directory and configure PATH to include tool directories
WORKDIR /app

# Configure PATH to use asdf shims
ENV PATH="${ASDF_DIR}:${ASDF_DIR}/shims:$PATH"

ENTRYPOINT ["/tini", "--"]

ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

# API preparation stage
FROM api-builder AS api-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=api --prod deploy --legacy /app/api-dist

# API runtime stage
FROM runtime AS api
WORKDIR /app
COPY --from=api-prep /app/api-dist ./
# copy migrations files for API service to run migrations at runtime
COPY --from=api-builder /app/packages/db/migrations ./migrations
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--enable-source-maps", "dist/serve.js"]

# Gateway preparation stage
FROM gateway-builder AS gateway-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=gateway --prod deploy --legacy /app/gateway-dist

# Gateway runtime stage
FROM runtime AS gateway
WORKDIR /app
COPY --from=gateway-prep /app/gateway-dist ./
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
CMD ["node", "--enable-source-maps", "dist/serve.js"]

# UI runtime stage
FROM runtime AS ui
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=ui-builder /app/apps/ui/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/ui
CMD ["node", "--enable-source-maps", "server.js"]

# Playground runtime stage
FROM runtime AS playground
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=playground-builder /app/apps/playground/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/playground
CMD ["node", "--enable-source-maps", "server.js"]

# Worker preparation stage
FROM worker-builder AS worker-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=worker --prod deploy --legacy /app/worker-dist

# Worker runtime stage
FROM runtime AS worker
WORKDIR /app
COPY --from=worker-prep /app/worker-dist ./
COPY --from=base-builder /app/.tool-versions ./
# The weekly new-models newsletter lists the changelog entries of its week.
COPY --from=worker-builder /app/apps/ui/src/content/changelog ./changelog
ENV CHANGELOG_DIR=/app/changelog
ENV NODE_ENV=production
CMD ["node", "--enable-source-maps", "dist/index.js"]

# Docs runtime stage
FROM runtime AS docs
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=docs-builder /app/apps/docs/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/docs
CMD ["node", "--enable-source-maps", "server.js"]

# Admin runtime stage
FROM runtime AS admin
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=admin-builder /app/ee/admin/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/ee/admin
CMD ["node", "--enable-source-maps", "server.js"]

# Code runtime stage
FROM runtime AS code
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=code-builder /app/apps/code/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/code
CMD ["node", "--enable-source-maps", "server.js"]

# Airside runtime stage
FROM runtime AS airside
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=airside-builder /app/apps/airside/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/airside
CMD ["node", "--enable-source-maps", "server.js"]
