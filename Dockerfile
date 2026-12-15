# 多阶段构建：前端在构建阶段编译，运行镜像只保留生产依赖。
FROM node:22-alpine AS build
WORKDIR /app

# 先复制清单，利用 Docker 层缓存
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/client/package.json packages/client/package.json
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/server packages/server
COPY packages/client packages/client
COPY scripts scripts
RUN npm run build:client
RUN npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/shared ./packages/shared
COPY --from=build /app/packages/server ./packages/server
COPY --from=build /app/packages/client/package.json ./packages/client/package.json
COPY --from=build /app/packages/client/dist ./packages/client/dist
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/tsconfig.json /app/tsconfig.base.json ./
COPY docker-entrypoint.sh /app/docker-entrypoint.sh

# 数据目录需要可写；证书由外部只读挂载
RUN mkdir -p /app/packages/server/data && chmod +x /app/docker-entrypoint.sh && chown -R node:node /app
ENV COLANWRITE_MODE=full
USER node

EXPOSE 8443

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const net=require('net');const s=net.connect(process.env.PORT||8443,'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),3000)"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
