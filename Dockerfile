# syntax=docker/dockerfile:1

# ---- 构建阶段：编译 TypeScript ----
FROM node:22-bookworm-slim AS builder
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build

# ---- 运行阶段：仅保留生产依赖、编译产物与静态页面 ----
FROM node:22-bookworm-slim AS runtime
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=9420 \
    MEDIA_DIR=/media \
    DATA_DIR=/data \
    CASTHUB_CONFIG_DIR=/data

# ffmpeg 用于内嵌字幕探测/抽取；ca-certificates 供 HTTPS 下载与目录更新使用。
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=builder /app/dist ./dist
COPY server/public ./public
RUN mkdir -p /media /data

# 默认保持 root 用户，便于 NAS 上 bind-mount 的 /data 首次写入。
# 若宿主机目录权限不允许，可在 docker-compose.yml 中改用 user: "uid:gid"。
VOLUME ["/media", "/data"]
EXPOSE 9420
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||9420)+'/').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
