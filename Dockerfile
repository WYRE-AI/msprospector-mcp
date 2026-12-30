# Digest pin for node:26.15.1-alpine (multi-arch index). Matches the WYRE fleet
# pin (e.g. cisa-mcp); bump deliberately after verifying the registry digest.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder
WORKDIR /app
COPY package*.json .npmrc ./
ARG GITHUB_TOKEN
RUN echo "//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}" >> .npmrc && \
    npm ci && \
    rm -f .npmrc
COPY . .
RUN npm run build

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runner

# Pull patched busybox when the base still ships an older revision.
RUN apk upgrade --no-cache busybox busybox-binsh
LABEL io.modelcontextprotocol.server.name="io.github.WYRE-AI/msprospector-mcp"
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 mcp
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./

# Prune devDependencies out of the shipped image — the builder stage needs
# them (tsc/vitest etc. for `npm run build`), but the runtime only
# executes `node dist/index.js` and never needs a test/build toolchain.
RUN npm prune --omit=dev && npm cache clean --force

USER mcp
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1
# Bind every interface inside the container. Host publish is loopback in
# docker-compose. Startup still refuses to run without a real CONDUIT_S2S_SECRET.
# MCP_ALLOW_INSECURE_DEV=1 refuses to start while this host is 0.0.0.0; that
# bypass only binds 127.0.0.1. Gateway mode reads vendor credentials from
# request headers and never falls back to image env credentials.
ENV MCP_TRANSPORT=http
ENV MCP_HTTP_PORT=8080
ENV MCP_HTTP_HOST=0.0.0.0
ENV AUTH_MODE=gateway
CMD ["node", "dist/index.js"]
