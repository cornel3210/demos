FROM node:24-bookworm-slim
ENV NODE_ENV=production DATA_DIR=/var/lib/plusone
WORKDIR /app
COPY package*.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN npm ci --registry="$NPM_REGISTRY" --omit=dev --no-audit --no-fund && npm cache clean --force \
    && install -d -m 0700 -o node -g node /var/lib/plusone /run/identityhub
COPY server.js security.js integration.js store.js rules.js catalog.js testing.js ./
COPY identityhub/client.js identityhub/security.js identityhub/protection.js identityhub/delivery.js identityhub/storage.js ./identityhub/
COPY public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1))"]
CMD ["node","server.js"]
