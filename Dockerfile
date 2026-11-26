FROM node:24.12.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production ADS_BIND_HOST=0.0.0.0 ADS_DB_PATH=/app/data/ads.sqlite
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir -p /app/data && chown node:node /app/data
COPY src ./src
COPY mcp ./mcp
USER node
EXPOSE 8787
CMD ["node", "src/main.ts"]
