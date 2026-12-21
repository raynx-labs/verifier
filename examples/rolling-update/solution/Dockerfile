# The service image for the rolling update task.
# Pinned base, no package manager step, runs as the unprivileged "node" user.
FROM node:20.18.1-alpine3.20

WORKDIR /app
COPY app/server.mjs ./server.mjs

ENV NODE_ENV=production \
    PORT=8080

USER node
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=2s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "server.mjs"]
