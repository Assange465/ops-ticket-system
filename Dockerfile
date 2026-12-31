FROM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY web web
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production UPLOAD_DIR=/data/uploads
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev -w server && npm cache clean --force && mkdir -p /data/uploads && chown -R node:node /data
COPY server/src server/src
COPY server/migrations server/migrations
COPY --from=web /app/web/dist web/dist
USER node
EXPOSE 3000
VOLUME /data/uploads
HEALTHCHECK --interval=15s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server/src/index.ts"]
