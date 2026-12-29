# Runs the migrations and the operator commands from their npm scripts, which need the development dependencies.
FROM node:22.24.0-bookworm-slim AS tools
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
USER node

FROM tools AS build
USER root
RUN npm run build && npm prune --omit=dev

# One image for the API, the coordinator and the worker. The command selects the role.
FROM node:22.24.0-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
# Runs node directly, not through npm, so that the process receives SIGTERM.
CMD ["node", "--enable-source-maps", "dist/web-server/server.js"]
