# Tiny internal helper: Node + anytype CLI on PATH.
# Preferred production base is your anytype-cli image:
#   docker build --build-arg BASE_IMAGE=anytype-cli:local ./space-helper
# Never publish this port to the public internet. Never mount docker.sock.
ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

USER root
WORKDIR /app
COPY server.mjs /app/server.mjs

RUN if ! command -v node >/dev/null 2>&1; then \
      echo "Base image must provide node or use BASE_IMAGE=node:22-bookworm-slim"; \
      exit 1; \
    fi \
 && groupadd -r helper 2>/dev/null || true \
 && useradd -r -g helper -d /app -s /usr/sbin/nologin helper 2>/dev/null || true \
 && chown -R helper:helper /app || true

USER helper
ENV HOST=0.0.0.0
ENV PORT=8787
EXPOSE 8787
CMD ["node", "/app/server.mjs"]
