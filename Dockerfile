FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json ./
COPY src ./src
RUN npm ci && npm run build

FROM node:22-bookworm-slim
RUN groupadd --system --gid 1001 gateway \
 && useradd --system --uid 1001 --gid gateway --home /app --shell /usr/sbin/nologin gateway \
 && mkdir -p /data \
 && chown gateway:gateway /data
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY public ./public
COPY assets ./assets
COPY package.json ./
USER gateway
ENV NODE_ENV=production
ENV GATEWAY_CONFIG_PATH=/app/config.json
EXPOSE 8080
CMD ["node", "--experimental-sqlite", "dist/index.js"]
