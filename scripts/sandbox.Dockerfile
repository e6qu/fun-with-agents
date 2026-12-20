FROM node:26.15.0-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN npm install --global --ignore-scripts pnpm@10.28.0 && \
    pnpm --filter fun-with-agents --filter @fwa/host-node... install --ignore-scripts --frozen-lockfile

FROM node:26.15.0-bookworm-slim
WORKDIR /app
COPY --from=build /app .
ENV FWA_SANDBOX_BIND=0.0.0.0 PORT=8080
EXPOSE 8080
USER node
ENTRYPOINT ["node", "scripts/sandbox-worker.ts", "--serve"]
