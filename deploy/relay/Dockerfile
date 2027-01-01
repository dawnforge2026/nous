# Self-Hosted Nous Zero-Knowledge Blind Relay
# Build from repository root:
#   docker build -f deploy/relay/Dockerfile -t nous-relay:latest .
FROM node:22-alpine AS builder
WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/cloud-relay/package.json packages/cloud-relay/package.json
COPY packages/core-engine/package.json packages/core-engine/package.json
COPY packages/git-workspace/package.json packages/git-workspace/package.json
COPY packages/knowledge/package.json packages/knowledge/package.json
COPY packages/node-runtimes/package.json packages/node-runtimes/package.json
COPY packages/channel-sdk/package.json packages/channel-sdk/package.json
COPY packages/channel-feishu/package.json packages/channel-feishu/package.json
COPY packages/channel-telegram/package.json packages/channel-telegram/package.json
COPY packages/channel-webhook/package.json packages/channel-webhook/package.json
COPY packages/provider-acp/package.json packages/provider-acp/package.json
COPY packages/provider-pi-acp/package.json packages/provider-pi-acp/package.json
COPY apps/hub/package.json apps/hub/package.json
COPY apps/node-agent/package.json apps/node-agent/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop-tauri/package.json apps/desktop-tauri/package.json
COPY spikes/package.json spikes/package.json

RUN pnpm install --frozen-lockfile

COPY packages/protocol packages/protocol
COPY packages/cloud-relay packages/cloud-relay

RUN pnpm --filter @nous/protocol build && pnpm --filter @nous/cloud-relay build

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV RELAY_HOST=0.0.0.0
ENV RELAY_PORT=9443
ENV RELAY_MAX_FRAME_BYTES=1048576
ENV RELAY_IDLE_TIMEOUT_MS=300000
ENV RELAY_MAX_PEERS_PER_ROOM=64

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/cloud-relay/package.json ./packages/cloud-relay/package.json
COPY --from=builder /app/packages/cloud-relay/dist ./packages/cloud-relay/dist
COPY --from=builder /app/packages/cloud-relay/node_modules ./packages/cloud-relay/node_modules

EXPOSE 9443

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.RELAY_PORT || '9443') + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--input-type=module", "-e", "import { createBlindRelayServer } from './packages/cloud-relay/dist/index.js'; const srv = createBlindRelayServer({ host: process.env.RELAY_HOST || '0.0.0.0', port: Number(process.env.RELAY_PORT || '9443'), maxFrameBytes: Number(process.env.RELAY_MAX_FRAME_BYTES || '1048576'), idleTimeoutMs: Number(process.env.RELAY_IDLE_TIMEOUT_MS || '300000'), maxPeersPerRoom: Number(process.env.RELAY_MAX_PEERS_PER_ROOM || '64') }); const info = await srv.start(); console.log(JSON.stringify({ status: 'blind_relay_started', ...info })); const stop = () => void srv.stop().finally(() => process.exit(0)); process.once('SIGINT', stop); process.once('SIGTERM', stop);"]
