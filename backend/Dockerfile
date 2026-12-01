# ---- build ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts

# ---- run ----
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/src ./src
COPY --from=build --chown=node:node /app/migrations ./migrations
COPY --from=build --chown=node:node /app/scripts/migrate.js ./scripts/migrate.js
COPY --from=build --chown=node:node /app/scripts/migrate-secrets.js ./scripts/migrate-secrets.js
COPY --from=build --chown=node:node /app/scripts/seed.js ./scripts/seed.js
COPY --from=build --chown=node:node /app/scripts/validate-config.js ./scripts/validate-config.js
COPY --chown=node:node package*.json ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8080/actuator/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"
CMD ["node", "src/server.js"]
