FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /opt/identityhub
COPY package*.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN npm ci --registry="$NPM_REGISTRY" --omit=dev --no-audit --no-fund && npm cache clean --force \
    && install -d -m 0700 -o node -g node /var/lib/identityhub /run/identityhub
COPY accounts.js delivery.js hub.js mfa.js protection.js security.js server.js providers.js social.js storage.js ./
COPY mfa.test.js providers.test.js ./
USER node
HEALTHCHECK --interval=10s --timeout=4s --start-period=5s --retries=3 CMD ["node","-e","require('http').get({socketPath:'/run/identityhub/api.sock',path:'/health'},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node","server.js"]
