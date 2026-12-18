# syntax=docker/dockerfile:1.7

FROM rust:1.94-slim-bookworm AS rust-engine
WORKDIR /engine
COPY native/zhixu-data/Cargo.toml native/zhixu-data/Cargo.lock ./
COPY native/zhixu-data/src ./src
RUN cargo build --release --locked

FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .
COPY --from=rust-engine /engine/target/release/zhixu-data ./native/bin/zhixu-data
RUN node node_modules/next/dist/bin/next build && node scripts/prepare-standalone.mjs
RUN if find .next/standalone -type f -name '.env*' -print -quit | grep -q .; then echo 'standalone contains forbidden environment files' >&2; exit 1; fi

FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

RUN groupadd --system --gid 1001 nodejs \
    && useradd --system --uid 1001 --gid nodejs nextjs \
    && mkdir -p /app/data \
    && chown nextjs:nodejs /app/data

COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "require('node:http').get('http://127.0.0.1:3000/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

CMD ["node", "server.js"]
