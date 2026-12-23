# ─────────────────────────────────────────────────────────────────────────────
# Home Finance — self-hosted personal finance tracker
#
# Build:
#   docker build -t home-finance .
#
# Run:
#   docker run -d \
#     --name home-finance \
#     --restart unless-stopped \
#     -p 3000:3000 \
#     -e FINANCE_DATABASE_URL=postgres://finance:<password>@<host>:5432/finance \
#     home-finance
#
# Then open http://your-homelab-ip:3000
# All data lives in that Postgres database (db/schema.pg.sql is applied on start).
#
# Base image is Debian slim (not Alpine) because @temporalio/worker ships
# prebuilt binaries for glibc only.
# ─────────────────────────────────────────────────────────────────────────────

FROM node:22-slim

# ca-certs for outbound HTTPS, wget for the health check
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates wget \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Enable pnpm via corepack (version pinned by package.json "packageManager").
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# Install dependencies first (layer cached unless the manifest/lockfile change).
# pnpm-workspace.yaml lists the dependencies allowed to run build scripts.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY . .

RUN mkdir -p uploads

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3000/health >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
