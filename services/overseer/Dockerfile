FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/tsconfig.json packages/core/
COPY services/bot-a/package.json services/bot-a/tsconfig.json services/bot-a/
COPY services/overseer/package.json services/overseer/tsconfig.json services/overseer/
RUN npm ci
COPY packages/core/src packages/core/src
COPY services/overseer/src services/overseer/src
RUN npm run build -w @receipts/core && npm run build -w @receipts/overseer

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY services/bot-a/package.json services/bot-a/
COPY services/overseer/package.json services/overseer/
RUN npm ci --omit=dev
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/services/overseer/dist services/overseer/dist
COPY supabase/seed/entities-seed.json supabase/seed/entities-seed.json
USER node
EXPOSE 8080
CMD ["node", "services/overseer/dist/index.js"]
