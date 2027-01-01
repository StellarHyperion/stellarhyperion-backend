ARG SOURCE_REVISION=unknown

FROM node:22.22.1-bookworm-slim@sha256:4f77a690f2f8946ab16fe1e791a3ac0667ae1c3575c3e4d0d4589e9ed5bfaf3d AS build
ARG SOURCE_REVISION
LABEL org.opencontainers.image.revision="${SOURCE_REVISION}"
WORKDIR /app
COPY package.json package-lock.json hyperion-protocol-0.1.0.tgz ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22.22.1-bookworm-slim@sha256:4f77a690f2f8946ab16fe1e791a3ac0667ae1c3575c3e4d0d4589e9ed5bfaf3d
ARG SOURCE_REVISION
LABEL org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.title="stellarhyperion-backend" \
      org.opencontainers.image.description="Hyperion backend service"
WORKDIR /app
# Credentials are runtime-only and never baked into the image. This image runs writers, so it
# takes DATABASE_URL (read-write) plus, to give the HTTP API its own least-privilege role,
# API_DATABASE_URL (read-only). `npm run migrate:up` reads MIGRATION_DATABASE_URL.
ENV NODE_ENV=production \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=8080 \
    INDEXER_ENABLED=true \
    RAILS_ENABLED=true \
    KEEPER_ENABLED=false \
    INDEXER_LEASE_TTL_MS=30000
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD node --eval "import('http').then(h=>{const r=h.get('http://127.0.0.1:8080/ready',s=>process.exit(s.statusCode===200?0:1));r.on('error',()=>process.exit(1));r.setTimeout(5000,()=>{r.destroy();process.exit(1)});})"
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY migrations-manifest.json ./
COPY bin ./bin
COPY deployments ./deployments
USER node
ENTRYPOINT ["node"]
CMD ["dist/main.js"]
