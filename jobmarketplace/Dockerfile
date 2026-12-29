FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY vendor/content ./vendor/content
RUN npm ci --no-audit --no-fund
COPY public ./public
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/vendor ./vendor
COPY --from=build /app/public ./public
COPY package.json server.js app.js identity.js content-config.js ./
COPY identityhub/client.js ./identityhub/client.js
RUN install -d -m 0700 -o node -g node /app/data /run/identityhub
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s CMD ["node","-e","require('http').get({hostname:'localhost',port:3000,path:'/health',headers:{host:new URL(process.env.PUBLIC_ORIGIN).host}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node","server.js"]
