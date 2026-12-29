FROM node:24-bookworm-slim
ENV NODE_ENV=production DATA_DIR=/var/lib/directory IDENTITY_SOCKET=/run/identityhub/api.sock
WORKDIR /app
COPY package*.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN npm install --registry="$NPM_REGISTRY" --omit=dev --no-audit --no-fund && npm cache clean --force \
    && install -d -m 0700 -o node -g node /var/lib/directory /run/identityhub
COPY server.js directory.js integration.js members.js demo.js content.json ./
COPY content ./content
COPY identityhub/client.js ./identityhub/
COPY public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1))"]
CMD ["node","server.js"]
